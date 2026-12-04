"""Phase 1, step 8b check: does mjlab build the riglab task with the frozen 153 inputs and 12 outputs?
(no training)

Run from the repo root, on the Mac:
    uv run python training/check_task.py
"""

import json

import torch
from mjlab.envs import ManagerBasedRlEnv
from mjlab.tasks.registry import list_tasks, load_env_cfg

from riglab.robot import POLICY_SPEC

TASK_ID = "Riglab-Velocity-Flat"
# mjlab must find the task by itself (entry point in pyproject.toml), so we have NOT imported riglab.tasks.
assert TASK_ID in list_tasks(), (
    f"{TASK_ID} is not registered. Run `uv sync --reinstall-package riglab` and try again."
)
print(f"task registered     : {TASK_ID} (found by mjlab through the entry point)")

spec = json.loads(POLICY_SPEC.read_text())
cfg = load_env_cfg(TASK_ID)
cfg.scene.num_envs = 2
env = ManagerBasedRlEnv(cfg=cfg, device="cpu")

obs = env.observation_manager
names = obs.active_terms["actor"]
dims = [int(d[0]) for d in obs.group_obs_term_dim["actor"]]
spec_terms = [(t["name"].replace("last_action", "actions"), t["size"]) for t in spec["observation"]["terms"]]

print("\nactor inputs        (mjlab vs policy_spec.json)")
ok = True
for (m_name, m_dim), (s_name, s_size) in zip(zip(names, dims), spec_terms):
    flag = "ok" if (m_name, m_dim) == (s_name, s_size) else "MISMATCH"
    ok &= flag == "ok"
    print(f"  {m_name:<18} {m_dim:>4}   {s_name:<18} {s_size:>4}   {flag}")
total = sum(dims)
print(f"  total              {total:>4}   expected {spec['observation']['total']}")
assert ok and total == spec["observation"]["total"] and len(names) == len(spec_terms), "inputs differ from policy_spec.json"

n_act = env.action_manager.total_action_dim
assert n_act == spec["action"]["size"], f"actions: {n_act}"
print(f"actions             : {n_act} (expected {spec['action']['size']})")

observation, _ = env.reset()
actor = observation["actor"]
scan = actor[0, 48:]
print(f"\nactor observation   : shape {tuple(actor.shape)}")
print(f"ground samples      : min {scan.min():.3f}  max {scan.max():.3f}  (expect about 0.35 to 0.42 on flat ground)")
for _ in range(5):
    env.step(torch.zeros(2, n_act))
print("5 steps with zero actions: OK")
ctl = spec["control"]
print(f"physics step        : {env.physics_dt} s (expected {ctl['physics_timestep_s']})")
print(f"policy rate         : {1 / env.step_dt:.0f} Hz (expected {ctl['policy_rate_hz']})")
assert abs(env.physics_dt - ctl["physics_timestep_s"]) < 1e-9 and round(1 / env.step_dt) == ctl["policy_rate_hz"], "timing differs from policy_spec.json"
print("\nALL CHECKS PASSED")
env.close()
