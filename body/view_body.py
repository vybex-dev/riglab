"""Open body/riglab.xml in MuJoCo's viewer window (Mac: must be run with mjpython).

    uv run mjpython body/view_body.py                          # hold still, inspect the shapes
    uv run mjpython body/view_body.py --drop                   # run physics: the body collapses (no motors yet)
    uv run mjpython body/view_body.py --sweep left_knee_joint  # swing ONE joint back and forth
    uv run mjpython body/view_body.py --sweep list             # print the 12 joint names

In --sweep mode the torso is held in place and the chosen joint swings +-0.5 rad, so you can
watch what each joint does. Positive directions are listed in generate_body.py.

Uses launch_passive because `mjpython -m mujoco.viewer` fails on this Mac (see VERSIONS.md).
Close the window to quit.
"""

import math
import sys
import time
from pathlib import Path

import mujoco
import mujoco.viewer

path = Path(__file__).resolve().parent / "riglab.xml"
model = mujoco.MjModel.from_xml_path(str(path))
data = mujoco.MjData(model)
drop = "--drop" in sys.argv

joint_names = [mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, j) for j in range(1, model.njnt)]
sweep_adr = None
if "--sweep" in sys.argv:
    i = sys.argv.index("--sweep")
    wanted = sys.argv[i + 1] if i + 1 < len(sys.argv) else "list"
    if wanted not in joint_names:
        print("Joints you can sweep:")
        for n in joint_names:
            print("  ", n)
        sys.exit(0 if wanted == "list" else f"Unknown joint: {wanted}")
    sweep_adr = model.jnt_qposadr[mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, wanted)]
    print(f"Sweeping {wanted} by +-0.5 rad. Close the window to quit.")

start = time.time()
with mujoco.viewer.launch_passive(model, data) as viewer:
    while viewer.is_running():
        if sweep_adr is not None:
            data.qpos[sweep_adr] = 0.5 * math.sin(2 * math.pi * 0.4 * (time.time() - start))
        if drop:
            mujoco.mj_step(model, data)
        else:
            mujoco.mj_forward(model, data)
        viewer.sync()
        time.sleep(model.opt.timestep)
