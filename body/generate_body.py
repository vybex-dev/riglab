"""Generate body/riglab.xml (the MuJoCo physics body) from body/measurements.json.

Phase 1, steps 2 and 3 of the riglab build guide.

Run from the repo root:
    uv run python body/measure_model.py     # step 1 (only if the model changed)
    uv run python body/generate_body.py     # steps 2 and 3: writes body/riglab.xml and checks it

Do not edit body/riglab.xml by hand. Change this script and run it again.

What this builds
----------------
A body made of simple boxes and capsules, shaped from the measurements (step 2),
with 6 joints in each leg (step 3):

    torso (root, can fall freely)
     |- head                       box                    no joints (fixed)
     |- upper_arm_L/R -> forearm_L/R   capsules          no joints (fixed)
     |- thigh_L/R   capsule   hip pitch, hip roll, hip yaw
         |- shin_L/R    capsule   knee
             |- foot_L/R    box       ankle pitch, ankle roll

Joint names, axes and order copy the Unitree G1 in mjlab, so mjlab's settings that
pick joints by name (".*_hip_pitch_joint" and so on) can be reused later.

Every joint is at angle 0 in the model's own pose (knees slightly bent). So the
zero pose looks exactly like the cartoon, and "no action" means "stay as drawn".

Sign rules, all by the right-hand rule on the MuJoCo axes (x forward, y left, z up):
    hip pitch   +  foot swings backward          (leg goes forward when negative)
    hip roll    +  foot moves toward the robot's left
    hip yaw     +  toes turn toward the robot's left
    knee        +  heel swings backward          (the knee bends more)
    ankle pitch +  toes point down
    ankle roll  +  left edge of the foot goes up

Masses, joint limits and motor strengths are step 4.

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

# Joints in tree order: (name, axis). Hip joints sit on the thigh body, the knee on the
# shin body, ankle joints on the foot body. Pitch is listed first at the hip, like the G1.
HIP_JOINTS = [("hip_pitch", "0 1 0"), ("hip_roll", "1 0 0"), ("hip_yaw", "0 0 1")]
KNEE_JOINTS = [("knee", "0 1 0")]
ANKLE_JOINTS = [("ankle_pitch", "0 1 0"), ("ankle_roll", "1 0 0")]
SIDE_NAME = {"L": "left", "R": "right"}


def joint_name(side, short):
    return f"{SIDE_NAME[side]}_{short}_joint"


# The order MuJoCo will number the 12 leg joints, and the order the policy will use.
JOINT_ORDER = [
    joint_name(side, short)
    for side in ("L", "R")
    for short, _ in HIP_JOINTS + KNEE_JOINTS + ANKLE_JOINTS
]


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

    def joints(group, pad):
        return [f'{pad}<joint name="{joint_name(side, short)}" axis="{axis}"/>' for short, axis in group]

    L = []
    L.append(f'{ind}<body name="thigh_{side}" pos="{fmt(sub(hip, torso_origin))}">')
    L.extend(joints(HIP_JOINTS, ind + "  "))
    L.append(capsule(f"thigh_{side}_geom", "leg", hip, knee, R_THIGH, hip, ind + "  "))
    L.append(f'{ind}  <body name="shin_{side}" pos="{fmt(sub(knee, hip))}">')
    L.extend(joints(KNEE_JOINTS, ind + "    "))
    L.append(capsule(f"shin_{side}_geom", "leg", knee, shin_end, R_SHIN, knee, ind + "    "))
    L.append(f'{ind}    <body name="foot_{side}" pos="{fmt(sub(ankle, knee))}">')
    L.extend(joints(ANKLE_JOINTS, ind + "      "))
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
    measured = json.loads(MEASUREMENTS.read_text())["key_numbers"]

    def bid(name):
        return mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, name)

    def jid(name):
        return mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, name)

    # ---- step 2 checks: shape, size, placement (at the zero pose)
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

    foot_geom = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, "foot_L_geom")
    checks = [
        ("loads in MuJoCo", True, ""),
        ("13 bodies (world + torso + head + 4 arm + 6 leg)", model.nbody == 13, f"got {model.nbody}"),
        ("soles touch the floor (lowest point = 0 m)", abs(z_lo) < 0.002, f"{z_lo:.4f} m"),
        ("robot is 1.2 m tall", abs(z_hi - 1.2) < 0.005, f"{z_hi:.4f} m"),
        ("left side is +y", data.xpos[bid("thigh_L")][1] > 0 > data.xpos[bid("thigh_R")][1], ""),
        ("feet point forward (+x)", data.geom_xpos[foot_geom][0] > data.xpos[bid("foot_L")][0], ""),
    ]

    # ---- step 3 checks: joints
    names = [mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, j) for j in range(1, model.njnt)]
    on_bodies = {mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_BODY, model.jnt_bodyid[j]) for j in range(model.njnt)}
    expected_axes = {joint_name(sd, sh): ax for sd in ("L", "R") for sh, ax in HIP_JOINTS + KNEE_JOINTS + ANKLE_JOINTS}
    axes_ok = all(
        list(model.jnt_axis[jid(n)]) == [float(v) for v in expected_axes[n].split()] for n in JOINT_ORDER
    )
    anchor_z = {
        "hip": data.xanchor[jid("left_hip_pitch_joint")][2],
        "knee": data.xanchor[jid("left_knee_joint")][2],
        "ankle": data.xanchor[jid("left_ankle_pitch_joint")][2],
    }
    anchors_ok = (
        abs(anchor_z["hip"] - measured["hip_height_m"]) < 0.002
        and abs(anchor_z["knee"] - measured["knee_height_m"]) < 0.002
        and abs(anchor_z["ankle"] - measured["ankle_height_m"]) < 0.002
    )
    checks += [
        ("12 leg joints in the planned order", names == JOINT_ORDER, ""),
        ("18 degrees of freedom (6 root + 12 legs)", model.nv == 18, f"got {model.nv}"),
        ("joints only on torso root, thighs, shins, feet (arms and head fixed)",
         on_bodies == {"torso", "thigh_L", "thigh_R", "shin_L", "shin_R", "foot_L", "foot_R"}, ""),
        ("joint axes are the planned ones", axes_ok, ""),
        ("hip, knee, ankle joints sit at the measured heights", anchors_ok,
         f"{anchor_z['hip']:.3f} / {anchor_z['knee']:.3f} / {anchor_z['ankle']:.3f} m"),
    ]

    # ---- sign checks: turn one joint by +0.3 rad and see which way things move
    def moved(joint):
        d = mujoco.MjData(model)
        d.qpos[:] = data.qpos
        d.qpos[model.jnt_qposadr[jid(joint)]] = 0.3
        mujoco.mj_forward(model, d)
        return d

    for side in ("L", "R"):
        f = bid(f"foot_{side}")
        foot0 = data.xpos[f]
        j = lambda short: joint_name(side, short)  # noqa: E731
        checks += [
            (f"{side}: hip pitch + swings the foot backward", moved(j("hip_pitch")).xpos[f][0] < foot0[0] - 0.01, ""),
            (f"{side}: hip roll + moves the foot toward the left", moved(j("hip_roll")).xpos[f][1] > foot0[1] + 0.01, ""),
            (f"{side}: hip yaw + turns the toes toward the left", moved(j("hip_yaw")).xmat[f].reshape(3, 3)[1, 0] > 0.2, ""),
            (f"{side}: knee + swings the heel backward", moved(j("knee")).xpos[f][0] < foot0[0] - 0.01, ""),
            (f"{side}: ankle pitch + points the toes down", moved(j("ankle_pitch")).xmat[f].reshape(3, 3)[2, 0] < -0.2, ""),
            (f"{side}: ankle roll + lifts the left edge of the foot", moved(j("ankle_roll")).xmat[f].reshape(3, 3)[2, 1] > 0.2, ""),
        ]

    print(f"\nChecks on {OUT.relative_to(ROOT)}:")
    ok = True
    for label, passed, note in checks:
        ok &= bool(passed)
        print(f"  [{'OK' if passed else 'FAIL'}] {label} {note}")

    print("\n  Joint order (this is the order the policy will use):")
    for i, n in enumerate(JOINT_ORDER):
        print(f"    {i:2d}  {n:26s} axis {expected_axes[n]}")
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
