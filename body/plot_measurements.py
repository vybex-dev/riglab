"""Draw front and side views of body/measurements.json so you can sanity-check it.

Run from the repo root:  uv run python body/plot_measurements.py
(needs matplotlib:  uv add matplotlib --dev  -- or run it with any Python that has it)
Writes body/measurements_check.png
"""

import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Rectangle

ROOT = Path(__file__).resolve().parent.parent
m = json.loads((ROOT / "body" / "measurements.json").read_text())

# Bones to join with lines (left leg, right leg, spine, head, left arm)
CHAINS = [
    ["55:UpperLeg.L", "57:LowerLeg.L", "59:LowerLeg.L_end"],
    ["60:UpperLeg.R", "62:LowerLeg.R", "64:LowerLeg.R_end"],
    ["6:Body", "8:Hips", "9:Abdomen", "10:Torso", "11:Neck", "12:Head", "14:Head_end"],
    ["15:Shoulder.L", "17:UpperArm.L", "19:LowerArm.L"],
    ["35:Shoulder.R", "37:UpperArm.R", "39:LowerArm.R"],
    ["3:Foot.L", "5:Foot.L_end"],
    ["67:Foot.R", "69:Foot.R_end"],
]

fig, axes = plt.subplots(1, 2, figsize=(11, 7))
views = [("Front view (looking at the robot's face)", 0, "x: left-right (m)"),
         ("Side view (robot faces right)", 2, "z: back-front (m)")]

for ax, (title, axis, xlabel) in zip(axes, views):
    for name, mesh in m["meshes"].items():
        lo, hi = mesh["min"], mesh["max"]
        ax.add_patch(Rectangle((lo[axis], lo[1]), hi[axis] - lo[axis], hi[1] - lo[1],
                               fill=True, alpha=0.12, ec="tab:blue", lw=1))
    for chain in CHAINS:
        pts = [m["bones"][k] for k in chain if k in m["bones"]]
        ax.plot([p[axis] for p in pts], [p[1] for p in pts], "-o", color="tab:red", ms=4, lw=1.5)
    for k in ("55:UpperLeg.L", "57:LowerLeg.L", "3:Foot.L"):
        p = m["bones"][k]
        ax.annotate(k.split(":")[1], (p[axis], p[1]), textcoords="offset points",
                    xytext=(8, 0), fontsize=8)
    ax.axhline(0, color="k", lw=1)
    ax.axhline(m["key_numbers"]["hip_height_m"], color="gray", ls="--", lw=0.8)
    ax.text(ax.get_xlim()[0], m["key_numbers"]["hip_height_m"] + 0.01, " hip height", fontsize=8, color="gray")
    ax.set_aspect("equal")
    ax.set_xlim(-0.5, 0.5)
    ax.set_ylim(-0.05, 1.25)
    ax.set_title(title)
    ax.set_xlabel(xlabel)
    ax.set_ylabel("height (m)")
    ax.grid(alpha=0.2)

fig.suptitle("riglab: measured robot, scaled to 1.2 m (blue boxes = meshes, red = bones)")
fig.tight_layout()
out = ROOT / "body" / "measurements_check.png"
fig.savefig(out, dpi=110)
print("Saved", out.relative_to(ROOT))
