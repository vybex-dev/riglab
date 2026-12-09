"""Phase D: score a trained checkpoint on saved failed courses from browser exports.

Modelled on tests/score_terrain.py (_CaseTerrainCfg), which stays untouched.
Run from the riglab folder:
  uv run python tests/score_courses.py <checkpoint.pt> <riglab_crashes.json> [more.json ...]
"""

from __future__ import annotations

import argparse
import json
import math
from dataclasses import dataclass, field
from pathlib import Path

import mujoco
import numpy as np

from mjlab.terrains.terrain_generator import SubTerrainCfg, TerrainGeneratorCfg, TerrainOutput
from riglab.course_world import layout_course
from riglab.practice import _build_course_snippet, _is_course_crash, _triage_kind, read_crashes
from riglab.terrains import CourseTerrainCfg

TASK_ID = "Riglab-Velocity-Rough"
HERE = Path(__file__).resolve().parent
ENV_SEED = 12345


@dataclass(kw_only=True)
class _CourseCaseTerrainCfg(SubTerrainCfg):
    """Emits each saved course snippet sequentially onto its dedicated 8 m tile."""

    courses: list[dict] = field(default_factory=list)
    _index: int = 0

    def function(
        self, difficulty: float, spec: mujoco.MjSpec, rng: np.random.Generator
    ) -> TerrainOutput:
        del difficulty
        idx = min(self._index, len(self.courses) - 1)
        self._index += 1
        sub = CourseTerrainCfg(size=self.size, courses=[self.courses[idx]])
        return sub.function(1.0, spec, rng)


def main() -> int:
    ap = argparse.ArgumentParser(description="Score a checkpoint on saved failed custom courses.")
    ap.add_argument("checkpoint", help="Path to the .pt policy checkpoint")
    ap.add_argument("crashes", nargs="+", help="One or more exported crash JSON files")
    ap.add_argument("--include-stretch", action="store_true", help="Include stretch-triaged courses")
    ap.add_argument("--no-shoves", action="store_true", help="Disable scripted shoves from crash records")
    args = ap.parse_args()

    import torch

    import mjlab.tasks  # noqa: F401
    from dataclasses import asdict
    from mjlab.envs import ManagerBasedRlEnv
    from mjlab.rl import MjlabOnPolicyRunner, RslRlVecEnvWrapper
    from mjlab.tasks.registry import load_env_cfg, load_rl_cfg, load_runner_cls
    from mjlab.utils.torch import configure_torch_backends

    ckpt = Path(args.checkpoint)
    assert ckpt.exists(), f"checkpoint not found: {ckpt}"

    raw_crashes = read_crashes(args.crashes)
    cases = []
    for c in raw_crashes:
        if not _is_course_crash(c):
            continue
        kind = _triage_kind(c)
        if kind == "beyond_robot":
            continue
        if kind == "stretch" and not args.include_stretch:
            continue
        snippet, warn = _build_course_snippet(c)
        if snippet is None:
            if warn:
                print(f"SKIP: {warn}")
            continue
        goal_x = layout_course(snippet)["goal_x"]
        speed = max(0.2, float(snippet.get("speed_mps", 0.5)))
        time_limit = goal_x / (0.5 * speed) + 3.0
        cases.append(
            {
                "crash_id": c["id"],
                "triage": kind,
                "course": snippet,
                "goal_x": goal_x,
                "speed": float(snippet.get("speed_mps", 0.5)),
                "shoves": c.get("shoves", []),
                "time_limit": time_limit,
            }
        )

    if not cases:
        print("No runnable course crashes found in the supplied export(s).")
        return 0

    n = len(cases)
    max_duration = max(c["time_limit"] for c in cases)

    configure_torch_backends()
    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    torch.manual_seed(ENV_SEED)

    env_cfg = load_env_cfg(TASK_ID, play=True)
    agent_cfg = load_rl_cfg(TASK_ID)
    env_cfg.scene.num_envs = n
    env_cfg.sim.nconmax = None
    if hasattr(env_cfg, "seed"):
        env_cfg.seed = ENV_SEED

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
        size=(8.0, 8.0),
        border_width=2.0,
        num_rows=num_rows,
        num_cols=num_cols,
        curriculum=False,
        sub_terrains={"case": _CourseCaseTerrainCfg(courses=[c["course"] for c in cases])},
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
    cmd = torch.tensor([[c["speed"], 0.0, 0.0] for c in cases], device=device, dtype=torch.float32)
    steps = int(round(max_duration / base.step_dt))

    shove_plan: dict[int, list[int]] = {}
    if not args.no_shoves:
        for i, c in enumerate(cases):
            for sh in c["shoves"]:
                step = int(round(float(sh["t"]) / base.step_dt))
                shove_plan.setdefault(step, []).append(i)

    spawn_pos = robot.data.root_link_pos_w.clone()
    goal_xs = torch.tensor([c["goal_x"] for c in cases], device=device)
    time_limits = torch.tensor([c["time_limit"] for c in cases], device=device)
    first_fall = torch.full((n,), -1, dtype=torch.long, device=device)
    pass_step = torch.full((n,), -1, dtype=torch.long, device=device)

    term.vel_command_b[:] = cmd
    obs = env.get_observations()

    for t in range(steps):
        term.vel_command_b[:] = cmd
        if t in shove_plan:
            ids = torch.tensor(shove_plan[t], device=device, dtype=torch.long)
            vel_w = robot.data.root_link_vel_w[ids].clone()
            vel_w[:, 0] += 0.3
            robot.write_root_link_velocity_to_sim(vel_w, env_ids=ids)
        with torch.no_grad():
            actions = policy(obs)
        obs, _, dones, extras = env.step(actions)

        sim_t = (t + 1) * base.step_dt
        dx = robot.data.root_link_pos_w[:, 0] - spawn_pos[:, 0]
        active = (first_fall < 0) & (pass_step < 0) & (sim_t <= time_limits)
        reached = active & (dx >= goal_xs)
        pass_step[reached] = t

        fell = dones.bool() & active
        timed_out = extras.get("time_outs")
        if timed_out is not None:
            fell = fell & ~timed_out.bool()
        first_fall[fell] = t

    n_pass = int((pass_step >= 0).sum())
    print("\n" + "=" * 60)
    print(f"checkpoint : {ckpt.parent.name}/{ckpt.name}")
    print(f"courses    : {n} saved failed course(s)")
    print(f"passed     : {n_pass} / {n}   (was failing, now passes)")
    print("=" * 60)

    out_dir = HERE / "results"
    out_dir.mkdir(exist_ok=True)
    out = out_dir / f"{ckpt.parent.name}_{ckpt.stem}_courses_n{n}.json"
    out.write_text(
        json.dumps(
            {
                "checkpoint": str(ckpt),
                "total": n,
                "passed": n_pass,
                "cases": [
                    {
                        "crash_id": c["crash_id"],
                        "course": c["course"]["name"],
                        "triage": c["triage"],
                        "passed": bool(pass_step[i] >= 0),
                        "fell": bool(first_fall[i] >= 0),
                    }
                    for i, c in enumerate(cases)
                ],
            },
            indent=1,
        )
    )
    print("saved course results:", out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
