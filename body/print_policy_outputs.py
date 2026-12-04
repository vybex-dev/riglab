"""Phase 1, step 7a: print what the policy SENDS OUT (its 12 outputs).

Run from the repo root:
    uv run python body/print_policy_outputs.py
"""

from pathlib import Path

import mujoco

XML = Path(__file__).resolve().parent / "riglab.xml"
DECIMATION = 4  # physics steps per policy decision (same as mjlab's walking task)

model = mujoco.MjModel.from_xml_path(str(XML))

step = model.opt.timestep
print(f"physics step : {step} s")
print(f"decimation   : {DECIMATION}")
print(f"policy rate  : {1 / (step * DECIMATION):.0f} Hz  (one decision every {step * DECIMATION} s)")
print()
print("output #  joint                     kp      max force   action scale")
for i in range(model.nu):
    joint_id = model.actuator_trnid[i, 0]
    joint = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, joint_id)
    kp = model.actuator_gainprm[i, 0]
    force = model.actuator_forcerange[i, 1]
    scale = 0.25 * force / kp  # the same recipe mjlab uses for the G1 robot
    print(f"{i:>8}  {joint:<24} {kp:7.2f}  {force:9.1f}  {scale:12.4f}")
