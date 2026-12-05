"""Phase 3, step 4: score a checkpoint on the fixed terrain tests (Slope, Stairs, Mountain).

Run from the riglab folder:
  uv run python tests/score_terrain.py <checkpoint.pt> --test slope
  uv run python tests/score_terrain.py <checkpoint.pt> --test stairs
  uv run python tests/score_terrain.py <checkpoint.pt> --test mountain
"""

import argparse
import json
import math
from dataclasses import asdict, dataclass, field
from pathlib import Path

import mujoco
import numpy as np

import mjlab.tasks  # noqa: F401
from mjlab.terrains import config as terrain_presets
from mjlab.terrains.terrain_generator import SubTerrainCfg, TerrainGeneratorCfg, TerrainOutput
from riglab.terrains import MOUNTAIN_PATCH_SIZE, MountainTerrainCfg

TASK_ID = "Riglab-Velocity-Rough"
HERE = Path(__file__).resolve().parent
ENV_SEED = 12345


@dataclass(kw_only=True)
class _CaseTerrainCfg(SubTerrainCfg):
    """Emits each fixed terrain case sequentially onto its dedicated patch slot."""

    cases: list[dict] = field(default_factory=list)
    test_name: str = ""
    _index: int = 0

    def function(
        self, difficulty: float, spec: mujoco.MjSpec, rng: np.random.Generator
    ) -> TerrainOutput:
        del difficulty, rng
        idx = min(self._index, len(self.cases) - 1)
        self._index += 1
        case = self.cases[idx]
        case_rng = np.random.default_rng(case["seed"])

        if self.test_name == "slope":
            grad = math.tan(math.radians(case["slope_deg"]))
            fn = (
                terrain_presets.hf_pyramid_slope_inv
                if case["direction"] == "up"
                else terrain_presets.hf_pyramid_slope
            )
            sub = fn(
                slope_range=(grad, grad),
                platform_width=2.0,
                border_width=0.30,
                horizontal_scale=0.30,
            )
            sub.size = self.size
            return sub.function(1.0, spec, case_rng)

        if self.test_name == "stairs":
            h = case["step_height_m"]
            fn = (
                terrain_presets.pyramid_stairs_inv
                if case["direction"] == "up"
                else terrain_presets.pyramid_stairs
            )
            sub = fn(
                step_height_range=(h, h),
                step_width=case["step_width_m"],
                platform_width=2.5,
                border_width=0.8,
            )
            sub.size = self.size
            return sub.function(1.0, spec, case_rng)

        if self.test_name == "mountain":
            sub = MountainTerrainCfg(
                size=self.size,
                height_range_m=(case["height_m"], case["height_m"]),
                fixed_steepness_deg=case["steepness_deg"],
                fixed_roughness_m=case["roughness_m"],
            )
            return sub.function(1.0, spec, case_rng)

        raise ValueError(f"Unknown terrain test: {self.test_name}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("checkpoint")
    ap.add_argument("--test", choices=["slope", "stairs", "mountain"], default="slope")
    ap.add_argument("--n", type=int, default=100, help="cases to run (100 quick, 500 full)")
    ap.add_argument("--min-speed", type=float, default=0.5)
    ap.add_argument("--no-shoves", action="store_true")
    args = ap.parse_args()

    import torch

    from mjlab.envs import ManagerBasedRlEnv
    from mjlab.rl import MjlabOnPolicyRunner, RslRlVecEnvWrapper
    from mjlab.tasks.registry import load_env_cfg, load_rl_cfg, load_runner_cls
    from mjlab.utils.torch import configure_torch_backends

    ckpt = Path(args.checkpoint)
    assert ckpt.exists(), f"checkpoint not found: {ckpt}"

    doc = json.loads((HERE / "terrain_tests.json").read_text())
    cases = doc["tests"][args.test][: args.n]
    n = len(cases)
    duration = cases[0]["duration_s"]
    assert all(c["duration_s"] == duration for c in cases)

    configure_torch_backends()
    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    torch.manual_seed(ENV_SEED)

    env_cfg = load_env_cfg(TASK_ID, play=True)
    agent_cfg = load_rl_cfg(TASK_ID)
    env_cfg.scene.num_envs = n
    env_cfg.sim.nconmax = None
    if hasattr(env_cfg, "seed"):
        env_cfg.seed = ENV_SEED

    # Deterministic spawn at each patch origin, facing +x, no random terrain reshuffle.
    env_cfg.events.pop("randomize_terrain", None)
    env_cfg.events["reset_base"].params["pose_range"] = {
        "x": (0.0, 0.0),
        "y": (0.0, 0.0),
        "z": (0.02, 0.02),
        "yaw": (0.0, 0.0),
    }

    num_cols = min(n, 10)
    num_rows = math.ceil(n / num_cols)
    assert env_cfg.scene.terrain is not None
    env_cfg.scene.terrain.terrain_generator = TerrainGeneratorCfg(
        seed=ENV_SEED,
        size=MOUNTAIN_PATCH_SIZE,
        border_width=2.0,
        num_rows=num_rows,
        num_cols=num_cols,
        curriculum=False,
        sub_terrains={"case": _CaseTerrainCfg(cases=cases, test_name=args.test)},
    )

    twist_cfg = env_cfg.commands["twist"]
    twist_cfg.ranges.heading = None
    for name, value in (
        ("resampling_time_range", (1e9, 1e9)),
        ("heading_command", False),
        ("rel_standing_envs", 0.0),
        ("rel_heading_envs", 0.0),
    ):
        if hasattr(twist_cfg, name):
            setattr(twist_cfg, name, value)

    env = ManagerBasedRlEnv(cfg=env_cfg, device=device)
    base = env.unwrapped
    terrain = base.scene.terrain
    assert terrain is not None and terrain.terrain_origins is not None
    terrain.env_origins[:] = terrain.terrain_origins.reshape(-1, 3)[:n]
    env.reset()

    env = RslRlVecEnvWrapper(env, clip_actions=agent_cfg.clip_actions)
    runner_cls = load_runner_cls(TASK_ID) or MjlabOnPolicyRunner
    runner = runner_cls(env, asdict(agent_cfg), device=device)
    runner.load(str(ckpt), load_cfg={"actor": True}, strict=True, map_location=device)
    policy = runner.get_inference_policy(device=device)

    term = base.command_manager.get_term("twist")
    robot = base.scene["robot"]
    cmd = torch.tensor(
        [[c["command"]["vx"], c["command"]["vy"], c["command"]["yaw"]] for c in cases],
        device=device,
        dtype=torch.float32,
    )
    steps = int(round(duration / base.step_dt))

    shove_plan: dict[int, list[tuple[int, float, float]]] = {}
    if not args.no_shoves:
        for i, c in enumerate(cases):
            for sh in c["shoves"]:
                step = int(round(sh["time_s"] / base.step_dt))
                shove_plan.setdefault(step, []).append((i, sh["vx"], sh["vy"]))

    spawn_pos = robot.data.root_link_pos_w.clone()
    first_fall = torch.full((n,), -1, dtype=torch.long, device=device)
    vx_sum = torch.zeros(n, device=device)
    alive_steps = torch.zeros(n, device=device)
    max_dist_xy = torch.zeros(n, device=device)
    max_dx = torch.zeros(n, device=device)
    max_dz = torch.zeros(n, device=device)
    summit_time_s = torch.full((n,), -1.0, device=device)

    if args.test == "mountain":
        req_dx = torch.tensor([c["summit_dx_m"] for c in cases], device=device)
        req_dz = torch.tensor([c["summit_dz_m"] for c in cases], device=device)

    term.vel_command_b[:] = cmd
    assert torch.allclose(term.command, cmd), "could not set the speed command"
    obs = env.get_observations()

    for t in range(steps):
        term.vel_command_b[:] = cmd
        if t in shove_plan:
            items = shove_plan[t]
            ids = torch.tensor([k[0] for k in items], device=device, dtype=torch.long)
            vel_w = robot.data.root_link_vel_w[ids].clone()
            vel_w[:, 0] += torch.tensor([k[1] for k in items], device=device)
            vel_w[:, 1] += torch.tensor([k[2] for k in items], device=device)
            robot.write_root_link_velocity_to_sim(vel_w, env_ids=ids)
        with torch.no_grad():
            actions = policy(obs)
        obs, _, dones, extras = env.step(actions)

        alive = first_fall < 0
        pos = robot.data.root_link_pos_w
        dx = pos[:, 0] - spawn_pos[:, 0]
        dy = pos[:, 1] - spawn_pos[:, 1]
        dz = pos[:, 2] - spawn_pos[:, 2]
        dist_xy = torch.sqrt(dx * dx + dy * dy)

        vx_sum += torch.where(alive, robot.data.root_com_lin_vel_b[:, 0], torch.zeros_like(vx_sum))
        alive_steps += alive.float()
        max_dist_xy = torch.where(alive, torch.maximum(max_dist_xy, dist_xy), max_dist_xy)
        max_dx = torch.where(alive, torch.maximum(max_dx, dx), max_dx)
        max_dz = torch.where(alive, torch.maximum(max_dz, dz), max_dz)

        if args.test == "mountain":
            at_top = alive & (summit_time_s < 0) & (dx >= req_dx) & (dz >= req_dz)
            summit_time_s = torch.where(at_top, torch.full_like(summit_time_s, t * base.step_dt), summit_time_s)

        fell = dones.bool() & alive
        timed_out = extras.get("time_outs")
        if timed_out is not None:
            fell = fell & ~timed_out.bool()
        first_fall[fell] = t

    fell_mask = (first_fall >= 0).cpu()
    n_fell = int(fell_mask.sum())
    mean_vx = (vx_sum / alive_steps.clamp(min=1)).cpu()
    cmd_vx = cmd[:, 0].cpu()
    max_dist_cpu = max_dist_xy.cpu()
    max_dz_cpu = max_dz.cpu()

    if args.test == "mountain":
        reached_mask = (summit_time_s >= 0).cpu()
        ok_mask = (~fell_mask) & reached_mask
        need = int(round(0.80 * n))
    else:
        min_dists = torch.tensor([c["min_dist_xy_m"] for c in cases])
        moved_mask = (mean_vx >= args.min_speed * cmd_vx) & (max_dist_cpu >= min_dists)
        ok_mask = (~fell_mask) & moved_mask
        need = int(round(0.90 * n))

    n_ok = int(ok_mask.sum())

    print("\n" + "=" * 60)
    print(f"checkpoint : {ckpt.parent.name}/{ckpt.name}")
    print(f"test       : {args.test}  ({n} cases, {duration:.0f} s each)")
    print(f"succeeded  : {n_ok} / {n}   (needs {need})   ->   {'PASS' if n_ok >= need else 'FAIL'}")
    if args.test == "mountain":
        n_short = int(((~fell_mask) & ~reached_mask).sum())
        print(f"fell {n_fell}, did not reach top {n_short}, median max climb {float(max_dz_cpu.median()):.2f} m")
    else:
        n_short = int(((~fell_mask) & ~moved_mask).sum())
        print(f"fell {n_fell}, stuck/too slow {n_short}, median travel {float(max_dist_cpu.median()):.2f} m")
    print("=" * 60)

    out_dir = HERE / "results"
    out_dir.mkdir(exist_ok=True)
    out = out_dir / f"{ckpt.parent.name}_{ckpt.stem}_{args.test}_n{n}.json"
    out.write_text(json.dumps({
        "checkpoint": str(ckpt),
        "test": args.test,
        "n": n,
        "fingerprint": doc["fingerprint"],
        "succeeded": n_ok,
        "fell": n_fell,
        "needed": need,
        "cases": [
            {
                "id": c["id"],
                "seed": c["seed"],
                "passed": bool(ok_mask[i]),
                "fell": bool(fell_mask[i]),
                "fell_at_s": (float(first_fall[i]) * base.step_dt if fell_mask[i] else None),
                "max_dist_xy_m": float(max_dist_cpu[i]),
                "max_dz_m": float(max_dz_cpu[i]),
                "summit_time_s": (float(summit_time_s[i]) if args.test == "mountain" and summit_time_s[i] >= 0 else None),
                "mean_vx": float(mean_vx[i]),
            }
            for i, c in enumerate(cases)
        ],
    }, indent=1))
    print("saved per-case results:", out)


if __name__ == "__main__":
    main()
