"""Phase 1, step 5b: hold the standing pose, in plain MuJoCo.

Run from the repo root:
    uv run python tests/stand_test.py            # numbers only
    uv run mjpython tests/stand_test.py --view   # also watch it in the viewer (Mac)

Two runs, 4 seconds each, every motor told "go to angle 0" (the pose as drawn):

  1. FREE:    nothing helps. The robot is expected to tip over. Nothing balances it yet;
              that will be the policy's job. This run only shows the difference.
  2. HARNESS: a soft invisible "harness" keeps the torso from tipping and drifting sideways,
              but it does NOT hold the robot up. It can only push forward/back/left/right and
              twist, never up. So the LEGS must carry the whole weight.

The harness run answers: do the legs, masses and motors work together? Is the weight where we
expect, do the joints barely sag, and are the motors far from their limits?
"""

import sys
import time
from pathlib import Path

import mujoco
import numpy as np

XML = Path(__file__).resolve().parent.parent / "body" / "riglab.xml"
SECONDS = 4.0
G = 9.81

model = mujoco.MjModel.from_xml_path(str(XML))
torso_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, "torso")
foot_geoms = {
    "left": mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, "foot_L_geom"),
    "right": mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, "foot_R_geom"),
}
robot_mass = float(model.body_subtreemass[torso_id])

# Harness strength (soft springs). Sideways push in N per metre, twist in Nm per radian.
K_SIDE, K_TWIST, D_TWIST = 2000.0, 600.0, 60.0


def make_harness(data):
    """Return a function that, called before each physics step, applies the harness."""
    xy0 = data.qpos[0:2].copy()
    quat0 = data.qpos[3:7].copy()

    def apply():
        # Sideways: a spring back to the start spot, plus a little damping. Nothing vertical.
        data.xfrc_applied[torso_id, 0:2] = -K_SIDE * (data.qpos[0:2] - xy0) - 180.0 * data.qvel[0:2]
        # Twist: a spring back to the upright start orientation.
        err = np.zeros(3)
        mujoco.mju_subQuat(err, data.qpos[3:7], quat0)
        spin = np.zeros(3)
        mujoco.mju_rotVecQuat(spin, data.qvel[3:6], data.qpos[3:7])  # spin in world axes
        data.xfrc_applied[torso_id, 3:6] = -K_TWIST * err - D_TWIST * spin

    return apply


def upright(data):
    rot = np.zeros(9)
    mujoco.mju_quat2Mat(rot, data.qpos[3:7])
    return float(rot.reshape(3, 3)[2, 2])  # 1 = straight up


def foot_force(data):
    """Upward force (N) the floor puts on each foot."""
    total = {"left": 0.0, "right": 0.0}
    wrench = np.zeros(6)
    for c in range(data.ncon):
        con = data.contact[c]
        for side, g in foot_geoms.items():
            if g in (con.geom1, con.geom2):
                mujoco.mj_contactForce(model, data, c, wrench)
                total[side] += wrench[0]  # component along the contact normal
    return total


def run(use_harness, view=False):
    data = mujoco.MjData(model)
    mujoco.mj_forward(model, data)
    z_start = float(data.qpos[2])
    apply = make_harness(data) if use_harness else (lambda: None)
    steps = int(SECONDS / model.opt.timestep)

    if view:
        from mujoco import viewer as mj_viewer

        with mj_viewer.launch_passive(model, data) as viewer:
            for _ in range(steps):
                if not viewer.is_running():
                    break
                apply()
                mujoco.mj_step(model, data)
                viewer.sync()
                time.sleep(model.opt.timestep)
    else:
        for _ in range(steps):
            apply()
            mujoco.mj_step(model, data)
    return data, z_start


# ---------------------------------------------------------------- run 1: free
free, _ = run(use_harness=False)
print(f"FREE run: after {SECONDS:.0f} s the torso is at {free.qpos[2]:.3f} m, uprightness {upright(free):+.2f}")
print("          (expected to fall over: nothing balances it yet)\n")

# ---------------------------------------------------------------- run 2: harness
data, z_start = run(use_harness=True, view="--view" in sys.argv)
forces = foot_force(data)
weight = robot_mass * G
total = forces["left"] + forces["right"]

print(f"HARNESS run: torso {z_start:.3f} m -> {data.qpos[2]:.3f} m, uprightness {upright(data):+.3f}")
print(f"  weight {weight:.1f} N, floor pushes up with {total:.1f} N "
      f"(left {forces['left']:.1f}, right {forces['right']:.1f})")
print("  joint        angle (deg)   torque (Nm) / cap   used")
worst_angle = 0.0
worst_used = 0.0
for a in range(model.nu):
    j = model.actuator_trnid[a][0]
    name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, j)
    angle = float(np.degrees(data.qpos[model.jnt_qposadr[j]]))
    cap = float(model.actuator_forcerange[a][1])
    torque = float(data.actuator_force[a])
    worst_angle = max(worst_angle, abs(angle))
    worst_used = max(worst_used, abs(torque) / cap)
    print(f"  {name:26s} {angle:+7.2f}   {torque:+8.2f} / {cap:3.0f}   {abs(torque) / cap * 100:3.0f}%")

sag = z_start - float(data.qpos[2])
checks = [
    ("free run falls over (as expected, nothing balances it)", upright(free) < 0.9),
    ("harness run stays upright (uprightness above 0.99)", upright(data) > 0.99),
    ("torso sags less than 2 cm", sag < 0.02),
    ("legs carry the full weight (floor force within 2% of weight)", abs(total - weight) < 0.02 * weight),
    ("both feet share the load (each between 40% and 60%)",
     all(0.4 * weight < f < 0.6 * weight for f in forces.values())),
    ("every joint stays within 8 deg of its target", worst_angle < 8.0),
    ("every motor uses less than half of its torque cap", worst_used < 0.5),
]
print()
failed = False
for name, ok in checks:
    print(f"  [{'OK' if ok else 'FAIL'}] {name}")
    failed = failed or not ok
sys.exit(1 if failed else 0)
