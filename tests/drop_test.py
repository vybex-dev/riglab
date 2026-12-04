"""Phase 1, step 5a: drop test. Does the body behave like a real object in plain MuJoCo?

Run from the repo root:
    uv run python tests/drop_test.py

We lift the robot 10 cm, let go, and run 3 seconds of physics with every motor told
"go to angle 0" (the pose as drawn). Nothing balances the robot, so it SHOULD fall over.
We are not testing balance here. We are testing that the body is not broken:
no NaN numbers, no exploding speeds, nothing falling through the floor,
and the robot comes to rest.
"""

import sys
from pathlib import Path

import mujoco
import numpy as np

XML = Path(__file__).resolve().parent.parent / "body" / "riglab.xml"
DROP_HEIGHT = 0.10  # metres
SECONDS = 3.0

model = mujoco.MjModel.from_xml_path(str(XML))
data = mujoco.MjData(model)
data.qpos[2] += DROP_HEIGHT  # qpos[2] is the torso's height (the free joint's z)
mujoco.mj_forward(model, data)

start_z = data.qpos[2]
steps = int(SECONDS / model.opt.timestep)
any_nan = False
max_speed = 0.0
min_z = start_z
for _ in range(steps):
    mujoco.mj_step(model, data)
    any_nan = any_nan or bool(np.isnan(data.qpos).any() or np.isnan(data.qvel).any())
    max_speed = max(max_speed, float(np.abs(data.qvel).max()))
    min_z = min(min_z, float(data.qpos[2]))

# How upright is the torso? 1.0 = standing straight, 0 = lying on its side.
rot = np.zeros(9)
mujoco.mju_quat2Mat(rot, data.qpos[3:7])
upright = rot.reshape(3, 3)[2, 2]
final_speed = float(np.abs(data.qvel).max())

print(f"start torso height {start_z:.3f} m -> end {data.qpos[2]:.3f} m (lowest {min_z:.3f} m)")
print(f"fastest joint/body speed seen {max_speed:.2f}, speed at the end {final_speed:.3f}")
print(f"torso uprightness at the end {upright:+.2f} (1 = straight up)")

checks = [
    ("no NaN numbers", not any_nan),
    ("nothing explodes (max speed under 50)", max_speed < 50),
    ("robot did not fall through the floor (torso stayed above 0.05 m)", min_z > 0.05),
    ("robot came to rest (speed under 0.2 at the end)", final_speed < 0.2),
]
failed = False
for name, ok in checks:
    print(f"  [{'OK' if ok else 'FAIL'}] {name}")
    failed = failed or not ok
sys.exit(1 if failed else 0)
