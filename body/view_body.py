"""Open body/riglab.xml in MuJoCo's viewer window (Mac: must be run with mjpython).

    uv run mjpython body/view_body.py          # hold the robot still, to inspect the shapes
    uv run mjpython body/view_body.py --drop   # let physics run: the statue falls on its feet

Uses launch_passive because `mjpython -m mujoco.viewer` fails on this Mac (see VERSIONS.md).
Close the window to quit.
"""

import sys
import time
from pathlib import Path

import mujoco
import mujoco.viewer

path = Path(__file__).resolve().parent / "riglab.xml"
model = mujoco.MjModel.from_xml_path(str(path))
data = mujoco.MjData(model)
drop = "--drop" in sys.argv

with mujoco.viewer.launch_passive(model, data) as viewer:
    while viewer.is_running():
        if drop:
            mujoco.mj_step(model, data)
        else:
            mujoco.mj_forward(model, data)
        viewer.sync()
        time.sleep(model.opt.timestep)
