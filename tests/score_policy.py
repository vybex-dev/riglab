"""Phase 2, step 5b-2: score a checkpoint on the fixed tests.   (v2: with shoves)

Each robot slot in one big batch gets one case from tests/fixed_tests.json:
its own speed command and its own seed-based case. All cases run together.
A case FAILS if mjlab's own `fell_over` termination fires before the time is up.

Run on Kaggle from the riglab folder, one test per run:
  uv run python tests/score_policy.py <checkpoint.pt> --test stand
  uv run python tests/score_policy.py <checkpoint.pt> --test walk
  uv run python tests/score_policy.py <checkpoint.pt> --test walk --n 500   # final scoring

Helper (run once, prints how mjlab pushes robots, so we can add shoves):
  uv run python tests/score_policy.py x --show-push-api
"""

import argparse
import inspect
import json
from dataclasses import asdict
from pathlib import Path

TASK_ID = "Riglab-Velocity-Flat"
HERE = Path(__file__).resolve().parent
ENV_SEED = 12345  # fixes the random body weight, grip, motor strength and start pose


def show_push_api():
    from mjlab.entity import Entity
    from mjlab.envs.mdp import events

    print("Entity methods about writing/velocity:")
    print([a for a in dir(Entity) if "write" in a or "velocity" in a])
    names = [a for a in dir(events) if "push" in a]
    print("events with 'push':", names)
    for n in names:
        try:
            print("\n" + inspect.getsource(getattr(events, n)))
        except Exception as e:  # noqa: BLE001
            print(n, "source not available:", repr(e))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("checkpoint")
    ap.add_argument("--test", choices=["stand", "walk", "run"], default="walk")
    ap.add_argument("--n", type=int, default=100, help="cases to run (100 quick, 500 full)")
    ap.add_argument("--min-speed", type=float, default=0.5,
                    help="a walk/run case only counts if it reached this share of its asked speed")
    ap.add_argument("--no-shoves", action="store_true", help="calm run, ignore the saved shoves")
    ap.add_argument("--show-push-api", action="store_true")
    args = ap.parse_args()

    if args.show_push_api:
        show_push_api()
        return

    import torch

    import mjlab.tasks  # noqa: F401
    from mjlab.envs import ManagerBasedRlEnv
    from mjlab.rl import MjlabOnPolicyRunner, RslRlVecEnvWrapper
    from mjlab.tasks.registry import load_env_cfg, load_rl_cfg, load_runner_cls
    from mjlab.utils.torch import configure_torch_backends

    ckpt = Path(args.checkpoint)
    assert ckpt.exists(), f"checkpoint not found: {ckpt}"

    doc = json.loads((HERE / "fixed_tests.json").read_text())
    cases = doc["tests"][args.test][: args.n]
    n = len(cases)
    duration = cases[0]["duration_s"]
    assert all(c["duration_s"] == duration for c in cases)

    configure_torch_backends()
    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    torch.manual_seed(ENV_SEED)

    # ---- build the environment the same way mjlab's play.py does -------------
    env_cfg = load_env_cfg(TASK_ID, play=True)   # play = no random pushes, no noise
    agent_cfg = load_rl_cfg(TASK_ID)
    env_cfg.scene.num_envs = n
    if hasattr(env_cfg, "seed"):
        env_cfg.seed = ENV_SEED

    # Stop mjlab from picking new random speeds while we test.
    twist_cfg = env_cfg.commands["twist"]
    # mjlab insists that heading_command=False comes with ranges.heading = None.
    twist_cfg.ranges.heading = None
    for name, value in (("resampling_time_range", (1e9, 1e9)), ("heading_command", False),
                        ("rel_standing_envs", 0.0), ("rel_heading_envs", 0.0)):
        if hasattr(twist_cfg, name):
            setattr(twist_cfg, name, value)

    env = ManagerBasedRlEnv(cfg=env_cfg, device=device)
    env = RslRlVecEnvWrapper(env, clip_actions=agent_cfg.clip_actions)
    runner_cls = load_runner_cls(TASK_ID) or MjlabOnPolicyRunner
    runner = runner_cls(env, asdict(agent_cfg), device=device)
    runner.load(str(ckpt), load_cfg={"actor": True}, strict=True, map_location=device)
    policy = runner.get_inference_policy(device=device)

    base = env.unwrapped
    term = base.command_manager.get_term("twist")
    robot = base.scene["robot"]
    cmd = torch.tensor([[c["command"]["vx"], c["command"]["vy"], c["command"]["yaw"]]
                        for c in cases], device=device, dtype=torch.float32)
    steps = int(round(duration / base.step_dt))

    # Shove schedule: policy step -> list of (robot slot, vx, vy). Same idea as mjlab's
    # push_by_setting_velocity: add a sudden speed kick to the robot's world-frame velocity.
    shove_plan: dict[int, list[tuple[int, float, float]]] = {}
    if not args.no_shoves:
        for i, c in enumerate(cases):
            for sh in c["shoves"]:
                step = int(round(sh["time_s"] / base.step_dt))
                shove_plan.setdefault(step, []).append((i, sh["vx"], sh["vy"]))

    first_fall = torch.full((n,), -1, dtype=torch.long, device=device)
    vx_sum = torch.zeros(n, device=device)
    alive_steps = torch.zeros(n, device=device)

    # ---- run all cases at once -------------------------------------------------
    obs = env.get_observations()
    for t in range(steps):
        term.vel_command_b[:] = cmd
        if t == 0:  # make sure our write really reached the command the policy reads
            assert torch.allclose(term.command, cmd), "could not set the speed command"
        if t in shove_plan:
            items = shove_plan[t]
            ids = torch.tensor([k[0] for k in items], device=device, dtype=torch.long)
            vel_w = robot.data.root_link_vel_w[ids].clone()   # (k, 6): x, y, z, then spin
            vel_w[:, 0] += torch.tensor([k[1] for k in items], device=device)
            vel_w[:, 1] += torch.tensor([k[2] for k in items], device=device)
            robot.write_root_link_velocity_to_sim(vel_w, env_ids=ids)
        with torch.no_grad():
            actions = policy(obs)
        obs, _, dones, extras = env.step(actions)

        alive = first_fall < 0
        vx_sum += torch.where(alive, robot.data.root_com_lin_vel_b[:, 0],
                              torch.zeros_like(vx_sum))
        alive_steps += alive.float()
        fell = dones.bool() & alive
        timed_out = extras.get("time_outs")
        if timed_out is not None:
            fell = fell & ~timed_out.bool()
        first_fall[fell] = t

    # ---- results ---------------------------------------------------------------
    fell_mask = first_fall >= 0
    n_fell = int(fell_mask.sum())
    mean_vx = (vx_sum / alive_steps.clamp(min=1)).cpu()
    cmd_vx = cmd[:, 0].cpu()
    # v3: a case only counts if it stayed up AND (for walk/run) really moved forward.
    # Commands under 0.2 m/s are nearly "stand", so only staying up is needed there.
    if args.test == "stand":
        moved_mask = torch.ones(n, dtype=torch.bool)
    else:
        moved_mask = (cmd_vx < 0.2) | (mean_vx >= args.min_speed * cmd_vx)
    ok_mask = (~fell_mask.cpu()) & moved_mask
    n_ok = int(ok_mask.sum())
    n_too_slow = int(((~fell_mask.cpu()) & ~moved_mask).sum())
    need = {"stand": n, "walk": int(round(0.95 * n)), "run": int(round(0.90 * n))}[args.test]

    print("\n" + "=" * 60)
    print(f"checkpoint : {ckpt.parent.name}/{ckpt.name}")
    print(f"test       : {args.test}  ({n} cases, {duration:.0f} s each, "
          f"{'no shoves' if args.no_shoves else 'with shoves'})")
    print(f"succeeded  : {n_ok} / {n}   (needs {need})   ->   "
          f"{'PASS' if n_ok >= need else 'FAIL'}")
    print(f"fell {n_fell}, too slow {n_too_slow} (under {args.min_speed*100:.0f}% of asked speed)")
    if n_fell:
        ft = first_fall[fell_mask].float().mul(base.step_dt).cpu()
        print(f"falls at   : median {ft.median():.1f} s, earliest {ft.min():.1f} s")
        bad = [cases[i]["id"] for i in torch.nonzero(fell_mask).flatten().tolist()[:8]]
        print("first fails:", ", ".join(bad))
    if args.test != "stand":
        ratio = float(mean_vx.sum() / cmd_vx.sum().clamp(min=1e-6))
        print(f"speed      : achieved {ratio * 100:.0f}% of the forward speed we asked for")
    print("=" * 60)

    out_dir = HERE / "results"
    out_dir.mkdir(exist_ok=True)
    out = out_dir / f"{ckpt.parent.name}_{ckpt.stem}_{args.test}_n{n}.json"
    out.write_text(json.dumps({
        "checkpoint": str(ckpt), "test": args.test, "n": n, "shoves": not args.no_shoves,
        "fingerprint": doc["fingerprint"], "succeeded": n_ok, "fell": n_fell, "too_slow": n_too_slow, "min_speed": args.min_speed, "needed": need,
        "cases": [{"id": c["id"], "seed": c["seed"], "fell": bool(fell_mask[i]),
                   "fell_at_s": (float(first_fall[i]) * base.step_dt if fell_mask[i] else None),
                   "mean_vx": float(mean_vx[i]), "cmd_vx": float(cmd_vx[i])}
                  for i, c in enumerate(cases)],
    }, indent=1))
    print("saved per-case results:", out)


if __name__ == "__main__":
    main()
