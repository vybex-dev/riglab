"""Generate body/riglab.xml (the MuJoCo physics body) from body/measurements.json.

Phase 1, step 2 of the riglab build guide.

Run from the repo root:
    uv run python body/measure_model.py     # step 1 (only if the model changed)
    uv run python body/generate_body.py     # step 2: writes body/riglab.xml and checks it

Do not edit body/riglab.xml by hand. Change this script and run it again.

What this step builds
---------------------
A body made of simple boxes and capsules, shaped from the measurements:

    torso (root, can fall freely)
     |- head                       box
     |- upper_arm_L/R -> forearm_L/R   capsules   (welded, no joints)
     |- thigh_L/R -> shin_L/R -> foot_L/R   capsule, capsule, box

There are NO joints yet except the free "root" joint that lets the whole body
move around. Hip, knee and ankle joints are step 3. Masses and the feet-to-shin
details are step 4. So right now the robot is a rigid statue in the model's own
pose (knees slightly bent, arms forward), standing exactly on the floor.

Axes: MuJoCo uses x = forward, y = left, z = up. The measurements file uses the
three.js axes (x = left, y = up, z = forward), so we convert with mj().
"""

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MEASUREMENTS = ROOT / "body" / "measurements.json"
OUT = ROOT / "body" / "riglab.xml"

# ---------------------------------------------------------------- my choices
# The visual shapes are chunkier than I want for physics, so capsule radii are
# chosen here instead of copied from the meshes. Metres.
R_THIGH = 0.035
R_SHIN = 0.045
R_UPPER_ARM = 0.040
R_FOREARM = 0.035

# Which measured bones/meshes make each limb. Keys are "<node index>:<name>"
# exactly as written in measurements.json.
LEGS = {
    "L": dict(hip="55:UpperLeg.L", knee="57:LowerLeg.L", ankle="3:Foot.L", foot_mesh="4:Foot.L"),
    "R": dict(hip="60:UpperLeg.R", knee="62:LowerLeg.R", ankle="67:Foot.R", foot_mesh="68:Foot.R"),
}
ARMS = {
    "L": dict(
        shoulder="17:UpperArm.L",
        elbow="19:LowerArm.L",
        fingertips=["23:Middle2.L_end", "26:Thumb2.L_end", "30:Index2.L_end", "34:Ring2.L_end"],
    ),
    "R": dict(
        shoulder="37:UpperArm.R",
        elbow="39:LowerArm.R",
        fingertips=["43:Middle2.R_end", "46:Thumb2.R_end", "50:Index2.R_end", "54:Ring2.R_end"],
    ),
}
HEAD_BONE = "12:Head"
TORSO_MESH = "7:Torso"
HEAD_MESH = "13:Head"


# ------------------------------------------------------------------ helpers
def mj(p):
    """File axes (x left, y up, z forward) -> MuJoCo axes (x forward, y left, z up)."""
    return (p[2], p[0], p[1])


def sub(a, b):
    return tuple(x - y for x, y in zip(a, b))


def mid(*points):
    n = len(points)
    return tuple(sum(p[i] for p in points) / n for i in range(3))


def fmt(v):
    return " ".join(f"{x:.4f}" for x in v)


def load():
    data = json.loads(MEASUREMENTS.read_text())
    bones = {k: mj(v) for k, v in data["bones"].items()}
    meshes = {k: {"min": mj(v["min"]), "max": mj(v["max"])} for k, v in data["meshes"].items()}
    return bones, meshes


# ------------------------------------------------------------ XML pieces
def box(name, cls, mesh, origin, ind):
    """A box the same size and place as a measured mesh. `origin` = parent body position."""
    lo, hi = mesh["min"], mesh["max"]
    centre = mid(lo, hi)
    half = tuple((b - a) / 2 for a, b in zip(lo, hi))
    return f'{ind}<geom name="{name}" class="{cls}" type="box" pos="{fmt(sub(centre, origin))}" size="{fmt(half)}"/>'


def capsule(name, cls, p1, p2, radius, origin, ind):
    """A capsule (a tube with round ends) from point p1 to point p2."""
    return (
        f'{ind}<geom name="{name}" class="{cls}" type="capsule" '
        f'fromto="{fmt(sub(p1, origin))} {fmt(sub(p2, origin))}" size="{radius:.4f}"/>'
    )


def leg_xml(side, torso_origin, bones, meshes, ind):
    cfg = LEGS[side]
    hip, knee, ankle = bones[cfg["hip"]], bones[cfg["knee"]], bones[cfg["ankle"]]
    foot = meshes[cfg["foot_mesh"]]

    # The shin tube stops where the foot starts, so it never pokes below the foot top.
    # We find the point on the knee->ankle line whose height is (foot top + shin radius).
    stop_z = foot["max"][2] + R_SHIN
    f = (knee[2] - stop_z) / (knee[2] - ankle[2])  # 0 = at knee, 1 = at ankle
    shin_end = tuple(k + f * (a - k) for k, a in zip(knee, ankle))

    L = []
    L.append(f'{ind}<body name="thigh_{side}" pos="{fmt(sub(hip, torso_origin))}">')
    L.append(capsule(f"thigh_{side}_geom", "leg", hip, knee, R_THIGH, hip, ind + "  "))
    L.append(f'{ind}  <body name="shin_{side}" pos="{fmt(sub(knee, hip))}">')
    L.append(capsule(f"shin_{side}_geom", "leg", knee, shin_end, R_SHIN, knee, ind + "    "))
    L.append(f'{ind}    <body name="foot_{side}" pos="{fmt(sub(ankle, knee))}">')
    L.append(box(f"foot_{side}_geom", "foot", foot, ankle, ind + "      "))
    L.append(f"{ind}    </body>")
    L.append(f"{ind}  </body>")
    L.append(f"{ind}</body>")
    return L


def arm_xml(side, torso_origin, bones, ind):
    cfg = ARMS[side]
    shoulder, elbow = bones[cfg["shoulder"]], bones[cfg["elbow"]]
    hand = mid(*[bones[k] for k in cfg["fingertips"]])  # middle of the four fingertips

    L = []
    L.append(f'{ind}<body name="upper_arm_{side}" pos="{fmt(sub(shoulder, torso_origin))}">')
    L.append(capsule(f"upper_arm_{side}_geom", "arm", shoulder, elbow, R_UPPER_ARM, shoulder, ind + "  "))
    L.append(f'{ind}  <body name="forearm_{side}" pos="{fmt(sub(elbow, shoulder))}">')
    L.append(capsule(f"forearm_{side}_geom", "arm", elbow, hand, R_FOREARM, elbow, ind + "    "))
    L.append(f"{ind}  </body>")
    L.append(f"{ind}</body>")
    return L


def build_xml(bones, meshes):
    # The torso is the root. Its origin sits halfway between the two hip joints.
    torso_origin = mid(bones[LEGS["L"]["hip"]], bones[LEGS["R"]["hip"]])
    head_pos = bones[HEAD_BONE]

    x = []
    x.append('<mujoco model="riglab">')
    x.append("  <!-- GENERATED by body/generate_body.py from body/measurements.json. Do not edit by hand. -->")
    x.append('  <compiler angle="radian"/>')
    x.append("")
    x.append("  <default>")
    x.append("    <!-- contype/conaffinity: parts of the robot touch the floor, not each other (no self-collision). -->")
    x.append('    <geom contype="2" conaffinity="1"/>')
    x.append('    <default class="torso"><geom rgba="0.30 0.55 0.85 1"/></default>')
    x.append('    <default class="head"><geom rgba="0.90 0.90 0.92 1"/></default>')
    x.append('    <default class="leg"><geom rgba="0.55 0.58 0.62 1"/></default>')
    x.append('    <default class="foot"><geom rgba="0.95 0.55 0.15 1"/></default>')
    x.append("    <!-- Arms only carry weight for now: they do not collide with anything. -->")
    x.append('    <default class="arm"><geom rgba="0.30 0.55 0.85 0.6" contype="0" conaffinity="0"/></default>')
    x.append("  </default>")
    x.append("")
    x.append("  <asset>")
    x.append('    <texture type="2d" name="grid" builtin="checker" rgb1="0.20 0.30 0.40" rgb2="0.10 0.20 0.30" width="300" height="300"/>')
    x.append('    <material name="grid" texture="grid" texrepeat="5 5" texuniform="true" reflectance="0.1"/>')
    x.append("  </asset>")
    x.append("")
    x.append("  <worldbody>")
    x.append('    <light pos="0 0 3" dir="0 0 -1" diffuse="0.8 0.8 0.8"/>')
    x.append('    <geom name="floor" type="plane" size="0 0 0.05" material="grid" contype="1" conaffinity="2"/>')
    x.append("")
    x.append(f'    <body name="torso" pos="{fmt(torso_origin)}">')
    x.append('      <freejoint name="root"/>')
    x.append(box("torso_geom", "torso", meshes[TORSO_MESH], torso_origin, "      "))
    x.append("")
    x.append(f'      <body name="head" pos="{fmt(sub(head_pos, torso_origin))}">')
    x.append(box("head_geom", "head", meshes[HEAD_MESH], head_pos, "        "))
    x.append("      </body>")
    for side in ("L", "R"):
        x.append("")
        x.extend(arm_xml(side, torso_origin, bones, "      "))
    for side in ("L", "R"):
        x.append("")
        x.extend(leg_xml(side, torso_origin, bones, meshes, "      "))
    x.append("    </body>")
    x.append("  </worldbody>")
    x.append("</mujoco>")
    return "\n".join(x) + "\n"


# ------------------------------------------------------------------ checks
def verify():
    """Load the file we just wrote in MuJoCo and check it makes sense."""
    import mujoco  # imported here so generating the file never needs MuJoCo

    if mujoco.__version__ != "3.11.0":
        print(f"WARNING: MuJoCo {mujoco.__version__} found, the project pins 3.11.0")

    model = mujoco.MjModel.from_xml_path(str(OUT))
    data = mujoco.MjData(model)
    mujoco.mj_forward(model, data)

    # Lowest and highest point of every solid shape (the floor is skipped).
    z_lo, z_hi = float("inf"), float("-inf")
    for g in range(model.ngeom):
        kind = model.geom_type[g]
        if kind == mujoco.mjtGeom.mjGEOM_PLANE:
            continue
        pos = data.geom_xpos[g]
        rot = data.geom_xmat[g].reshape(3, 3)
        size = model.geom_size[g]
        if kind == mujoco.mjtGeom.mjGEOM_BOX:
            zs = [pos[2] + (rot @ (size * [sx, sy, sz]))[2] for sx in (-1, 1) for sy in (-1, 1) for sz in (-1, 1)]
        elif kind == mujoco.mjtGeom.mjGEOM_CAPSULE:
            axis = rot[:, 2] * size[1]
            zs = [pos[2] + axis[2] + size[0], pos[2] + axis[2] - size[0], pos[2] - axis[2] + size[0], pos[2] - axis[2] - size[0]]
        else:
            raise SystemExit(f"Unexpected shape type {kind}")
        z_lo, z_hi = min(z_lo, *zs), max(z_hi, *zs)

    def pos_of(body):
        return data.xpos[mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, body)]

    foot_geom = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, "foot_L_geom")
    checks = [
        ("loads in MuJoCo", True, ""),
        ("13 bodies (world + torso + head + 4 arm + 6 leg)", model.nbody == 13, f"got {model.nbody}"),
        ("only one joint (the free root)", model.njnt == 1, f"got {model.njnt}"),
        ("soles touch the floor (lowest point = 0 m)", abs(z_lo) < 0.002, f"{z_lo:.4f} m"),
        ("robot is 1.2 m tall", abs(z_hi - 1.2) < 0.005, f"{z_hi:.4f} m"),
        ("left side is +y", pos_of("thigh_L")[1] > 0 > pos_of("thigh_R")[1], ""),
        ("feet point forward (+x)", data.geom_xpos[foot_geom][0] > pos_of("foot_L")[0], ""),
        ("hips near 0.40 m", abs(pos_of("thigh_L")[2] - 0.40) < 0.02, f"{pos_of('thigh_L')[2]:.4f} m"),
    ]
    print(f"\nChecks on {OUT.relative_to(ROOT)}:")
    ok = True
    for label, passed, note in checks:
        ok &= bool(passed)
        print(f"  [{'OK' if passed else 'FAIL'}] {label} {note}")
    print(f"\n  shapes: {model.ngeom - 1} + floor, bodies: {model.nbody - 1}, "
          f"total mass: {model.body_subtreemass[1]:.1f} kg (meaningless until step 4)")
    if not ok:
        sys.exit("Body check failed - do not build on this file yet.")


def main():
    bones, meshes = load()
    OUT.write_text(build_xml(bones, meshes))
    print(f"Saved {OUT.relative_to(ROOT)}")
    verify()


if __name__ == "__main__":
    main()
