"""Phase 1, steps 8a + 8b-1 check: does mjlab understand the riglab robot? (no training)

Run from the repo root, on the Mac:
    uv run python training/check_robot.py
"""

import json

import mujoco
import torch
from mjlab.entity.entity import Entity

from riglab import ground_grid, robot

policy = json.loads(robot.POLICY_SPEC.read_text())
expected = [j["name"] for j in policy["action"]["joints"]]

entity = Entity(robot.get_riglab_robot_cfg())
model = entity.spec.compile()

print("mujoco version      :", mujoco.__version__)
print("compiled            : OK")
print("joints (mjlab)      :", len(entity.joint_names))
print("actuators (mjlab)   :", len(entity.actuator_names))
assert list(entity.actuator_names) == expected, "actuator order differs from policy_spec.json"
assert list(entity.joint_names)[:12] == expected, "joint order differs from policy_spec.json"
print("order check         : OK (same 12 outputs, same order as policy_spec.json)")

groups = [int(g) for g in model.geom_group]
assert all(g == 1 for g in groups), "robot geoms must be in group 1 so ground rays ignore them"
print("geom groups         : OK (all robot geoms in group 1)")

offsets, directions = ground_grid.RiglabGridPatternCfg().generate_rays(None, "cpu")
assert offsets.shape == (105, 3) and directions.shape == (105, 3)
assert torch.allclose(directions[:, 2], torch.tensor(-1.0))
print("ground grid         : OK (105 rays, pointing straight down)")
print("  first ray offset  :", [round(v, 2) for v in offsets[0].tolist()], "(expect [-0.4, -0.3, 0.0])")
print("  last ray offset   :", [round(v, 2) for v in offsets[-1].tolist()], "(expect [1.0, 0.3, 0.0])")

print("\nALL CHECKS PASSED")
