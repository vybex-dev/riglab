"""Show what each left-leg joint does when it turns by +0.4 rad (about 23 degrees).

Grey = zero pose. Red = joint turned. Each panel is drawn from the side that shows the
motion best. The leg is drawn as hip -> knee -> ankle plus a line along the sole of the foot.

Run from the repo root:  uv run python body/plot_joints.py
Writes body/riglab_joints.png
"""

from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import mujoco

ROOT = Path(__file__).resolve().parent.parent
model = mujoco.MjModel.from_xml_path(str(ROOT / "body" / "riglab.xml"))
ANGLE = 0.4

# joint, horizontal axis, vertical axis, view name, what + means
PANELS = [
    ("left_hip_pitch_joint", 0, 2, "side", "foot swings backward"),
    ("left_hip_roll_joint", 1, 2, "front", "foot moves to the left"),
    ("left_hip_yaw_joint", 0, 1, "top", "toes turn to the left"),
    ("left_knee_joint", 0, 2, "side", "heel swings backward"),
    ("left_ankle_pitch_joint", 0, 2, "side", "toes point down"),
    ("left_ankle_roll_joint", 1, 2, "front", "left edge of foot goes up"),
]
LABEL = {0: "x: forward", 1: "y: left", 2: "z: up"}


def pose(joint=None, angle=0.0):
    d = mujoco.MjData(model)
    mujoco.mj_forward(model, d)
    if joint:
        d.qpos[model.jnt_qposadr[mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, joint)]] = angle
        mujoco.mj_forward(model, d)
    body = lambda n: d.xpos[mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, n)]  # noqa: E731
    g = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, "foot_L_geom")
    rot, size, c = d.geom_xmat[g].reshape(3, 3), model.geom_size[g], d.geom_xpos[g]
    # Two ways to draw the sole: heel->toe (for side and top views) and right edge->left edge (front view).
    heel = c + rot @ [-size[0], 0, -size[2]]
    toe = c + rot @ [size[0], 0, -size[2]]
    right = c + rot @ [0, -size[1], -size[2]]
    left = c + rot @ [0, size[1], -size[2]]
    return [body("thigh_L"), body("shin_L"), body("foot_L")], (heel, toe), (right, left)


fig, axes = plt.subplots(2, 3, figsize=(12, 8))
for ax, (joint, h, v, view, meaning) in zip(axes.flat, PANELS):
    for angle, colour, label in [(0.0, "0.6", "zero"), (ANGLE, "tab:red", f"+{ANGLE}")]:
        chain, side_sole, front_sole = pose(joint, angle) if angle else pose()
        a, b = front_sole if view == "front" else side_sole
        ax.plot([p[h] for p in chain], [p[v] for p in chain], "-o", color=colour, lw=3, ms=5, label=label)
        ax.plot([a[h], b[h]], [a[v], b[v]], "-", color=colour, lw=5, solid_capstyle="round")
    ax.set_aspect("equal")
    ax.grid(alpha=0.25)
    ax.set_xlabel(LABEL[h])
    ax.set_ylabel(LABEL[v])
    ax.set_title(f"{joint.replace('left_', '').replace('_joint', '')}  ({view} view)\n+ = {meaning}", fontsize=10)
    ax.legend(loc="best", fontsize=8)
fig.suptitle("riglab left leg: what a positive joint angle does (grey = zero pose, red = +0.4 rad)")
fig.tight_layout()
out = ROOT / "body" / "riglab_joints.png"
fig.savefig(out, dpi=100)
print("Saved", out.relative_to(ROOT))
