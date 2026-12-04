"""Draw front and side views of body/riglab.xml, straight from what MuJoCo loaded.

Run from the repo root:  uv run python body/plot_body.py
(needs matplotlib, same as plot_measurements.py)
Writes body/riglab_check.png
"""

from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import mujoco
from matplotlib.patches import Circle, Polygon, Rectangle

ROOT = Path(__file__).resolve().parent.parent
model = mujoco.MjModel.from_xml_path(str(ROOT / "body" / "riglab.xml"))
data = mujoco.MjData(model)
mujoco.mj_forward(model, data)

COLOURS = {"torso_geom": "#4d8cd9", "head_geom": "#d9d9de", "foot": "#f28c26", "leg": "#8c949e", "arm": "#4d8cd9"}


def colour(name):
    if name.startswith("foot"):
        return COLOURS["foot"]
    if name.startswith(("thigh", "shin")):
        return COLOURS["leg"]
    if "arm" in name:
        return COLOURS["arm"]
    return COLOURS.get(name, "gray")


def stadium(ax, p1, p2, r, c):
    """A capsule seen from the side is two circles joined by a rectangle."""
    import numpy as np

    p1, p2 = np.array(p1), np.array(p2)
    d = p2 - p1
    n = np.linalg.norm(d)
    if n > 1e-9:
        perp = np.array([-d[1], d[0]]) / n * r
        ax.add_patch(Polygon([p1 + perp, p2 + perp, p2 - perp, p1 - perp], color=c, alpha=0.55, lw=0))
    for p in (p1, p2):
        ax.add_patch(Circle(p, r, color=c, alpha=0.55, lw=0))


fig, axes = plt.subplots(1, 2, figsize=(11, 7))
# (title, horizontal axis index in MuJoCo xyz). Front view: y (left is to the right). Side view: x (forward is to the right).
for ax, (title, h, label) in zip(axes, [("Front view (robot's left is on your right)", 1, "y: left (m)"),
                                         ("Side view (robot faces right)", 0, "x: forward (m)")]):
    for g in range(model.ngeom):
        name = model.geom_bodyid[g]
        gname = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_GEOM, g)
        kind = model.geom_type[g]
        if kind == mujoco.mjtGeom.mjGEOM_PLANE:
            continue
        pos = data.geom_xpos[g]
        size = model.geom_size[g]
        c = colour(gname)
        if kind == mujoco.mjtGeom.mjGEOM_BOX:
            ax.add_patch(Rectangle((pos[h] - size[h], pos[2] - size[2]), 2 * size[h], 2 * size[2],
                                   color=c, alpha=0.55, lw=0))
        else:  # capsule
            axis = data.geom_xmat[g].reshape(3, 3)[:, 2] * size[1]
            stadium(ax, (pos[h] - axis[h], pos[2] - axis[2]), (pos[h] + axis[h], pos[2] + axis[2]), size[0], c)
    for b in range(1, model.nbody):
        p = data.xpos[b]
        ax.plot(p[h], p[2], "k.", ms=4)
    ax.axhline(0, color="k", lw=1)
    ax.set_aspect("equal")
    ax.set_xlim(-0.5, 0.5)
    ax.set_ylim(-0.05, 1.25)
    ax.set_title(title)
    ax.set_xlabel(label)
    ax.set_ylabel("height (m)")
    ax.grid(alpha=0.2)

fig.suptitle("riglab physics body as loaded by MuJoCo (dots = body origins)")
fig.tight_layout()
out = ROOT / "body" / "riglab_check.png"
fig.savefig(out, dpi=110)
print("Saved", out.relative_to(ROOT))
