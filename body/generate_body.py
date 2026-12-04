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

Step 4a (masses) is MASS_KG below. Step 4b (joint limits) is LIMITS_ANATOMICAL below.
Step 4c (motors) is MOTORS below.

Axes: MuJoCo uses x = forward, y = left, z = up. The measurements file uses the
three.js axes (x = left, y = up, z = forward), so we convert with mj().
"""

import json
import math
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

# Step 4a: how heavy each piece is, in kilograms (my suggestions, tune later).
# Real robots are not solid: the head is a light shell, the heavy battery and computer
# sit in the torso, and the leg motors sit up near the hips. We give every shape an
# explicit mass; MuJoCo works out how hard it is to spin from the shape's size.
MASS_KG = dict(
    torso=10.0,
    head=1.5,       # light on purpose: it is huge but must not tip the robot over
    upper_arm=0.9,  # each
    forearm=0.7,    # each
    thigh=2.5,      # each
    shin=1.5,       # each
    foot=0.8,       # each
)
TOTAL_MASS_KG = (
    MASS_KG["torso"] + MASS_KG["head"]
    + 2 * (MASS_KG["upper_arm"] + MASS_KG["forearm"] + MASS_KG["thigh"] + MASS_KG["shin"] + MASS_KG["foot"])
)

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

# Step 4b: joint limits, in radians, measured from the NEUTRAL pose: legs straight, thighs
# vertical, feet flat, ankles at right angles to the shins (this is also how the Unitree G1
# measures its joints). Written as (lowest, highest). My suggestions, tune later.
#   hip pitch  : negative = leg swings forward, positive = backward
#   hip roll   : positive = leg moves toward the robot's left (so the sides are mirrored)
#   hip yaw    : toes turn left (+) or right (-)
#   knee       : 0 = straight, positive = bent. A hair below 0 so the knee is not rigid.
#   ankle pitch: positive = toes down
#   ankle roll : positive = left edge of the foot goes up
# The G1 allows far bigger hip ranges (it can dance and kick). We only need to walk and
# climb, and tight limits stop the learner from trying silly poses.
LIMITS_ANATOMICAL = {
    ("L", "hip_pitch"): (-1.8, 0.9),
    ("R", "hip_pitch"): (-1.8, 0.9),
    ("L", "hip_roll"): (-0.4, 0.8),
    ("R", "hip_roll"): (-0.8, 0.4),
    ("L", "hip_yaw"): (-0.7, 0.7),
    ("R", "hip_yaw"): (-0.7, 0.7),
    ("L", "knee"): (-0.087, 2.6),
    ("R", "knee"): (-0.087, 2.6),
    ("L", "ankle_pitch"): (-0.87, 0.52),
    ("R", "ankle_pitch"): (-0.87, 0.52),
    ("L", "ankle_roll"): (-0.26, 0.26),
    ("R", "ankle_roll"): (-0.26, 0.26),
}

# Step 4c: motor strengths. Each leg joint gets one motor that works like a spring with a
# shock absorber ("PD control"): the policy says "go to this angle" and the motor pushes
# toward it, harder the further away it is.
#   effort   = the most torque the motor can ever give, in newton-metres (Nm)
#   armature = how much the spinning motor and gearbox resist a change of speed (kg m^2).
#              Real motors have a heavy rotor behind a gearbox, which makes the joint feel
#              heavier and keeps the simulation calm.
# The armature numbers and the way kp and kd are worked out are copied from mjlab's
# Unitree G1 (mjlab/asset_zoo/robots/unitree_g1/g1_constants.py), so training matches it.
# The effort limits are the G1's (88, 139 and 50 Nm) times 0.6, because riglab weighs 24 kg
# and the G1 weighs about 35 kg. My suggestions, tune later.
ARMATURE_SMALL = 0.003609725 * 2  # G1 ankles: two small motors working together
ARMATURE_MEDIUM = 0.01017752004  # G1 hip pitch and hip yaw
ARMATURE_LARGE = 0.025101925  # G1 hip roll and knee
MOTORS = {
    "hip_pitch": dict(effort=55.0, armature=ARMATURE_MEDIUM),
    "hip_roll": dict(effort=85.0, armature=ARMATURE_LARGE),
    "hip_yaw": dict(effort=55.0, armature=ARMATURE_MEDIUM),
    "knee": dict(effort=85.0, armature=ARMATURE_LARGE),
    "ankle_pitch": dict(effort=30.0, armature=ARMATURE_SMALL),
    "ankle_roll": dict(effort=30.0, armature=ARMATURE_SMALL),
}
NATURAL_FREQ_HZ = 10.0  # how fast a joint swings to its target
DAMPING_RATIO = 2.0  # 2 = heavily damped: no wobbling around the target
TIMESTEP = 0.005  # physics step: 200 steps per second (mjlab's velocity task also uses this)


def motor_gains(short):
    """kp (spring strength, Nm per radian) and kd (shock absorber, Nm per rad/s)."""
    w = 2 * math.pi * NATURAL_FREQ_HZ
    a = MOTORS[short]["armature"]
    return a * w * w, 2 * DAMPING_RATIO * a * w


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


def neutral_offsets(hip, knee, ankle):
    """How far each pitch joint must turn from the file's zero pose to reach the neutral pose.

    Our zero pose is the cartoon's own, with bent knees. In it the thigh leans forward by
    `thigh` and the shin leans forward (toward the top) by `shin`, both measured in the
    side view (x forward, z up). The three offsets add up to 0, so at the neutral pose the
    foot is flat.
    """
    thigh = math.atan2(knee[0] - hip[0], hip[2] - knee[2])
    shin = math.atan2(knee[0] - ankle[0], knee[2] - ankle[2])
    return {"hip_pitch": thigh, "knee": -(thigh + shin), "ankle_pitch": shin}


def joint_range(side, short, offsets):
    """Limits as MuJoCo needs them: the neutral-pose limits shifted by the offset."""
    lo, hi = LIMITS_ANATOMICAL[(side, short)]
    off = offsets.get(short, 0.0)
    return lo + off, hi + off


def load():
    data = json.loads(MEASUREMENTS.read_text())
    bones = {k: mj(v) for k, v in data["bones"].items()}
    meshes = {k: {"min": mj(v["min"]), "max": mj(v["max"])} for k, v in data["meshes"].items()}
    return bones, meshes


# ------------------------------------------------------------ XML pieces
def box(name, cls, mesh, origin, ind, mass):
    """A box the same size and place as a measured mesh. `origin` = parent body position."""
    lo, hi = mesh["min"], mesh["max"]
    centre = mid(lo, hi)
    half = tuple((b - a) / 2 for a, b in zip(lo, hi))
    return f'{ind}<geom name="{name}" class="{cls}" type="box" pos="{fmt(sub(centre, origin))}" size="{fmt(half)}" mass="{mass}"/>'


def capsule(name, cls, p1, p2, radius, origin, ind, mass):
    """A capsule (a tube with round ends) from point p1 to point p2."""
    return (
        f'{ind}<geom name="{name}" class="{cls}" type="capsule" '
        f'fromto="{fmt(sub(p1, origin))} {fmt(sub(p2, origin))}" size="{radius:.4f}" mass="{mass}"/>'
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

    offsets = neutral_offsets(hip, knee, ankle)

    def joints(group, pad):
        out = []
        for short, axis in group:
            lo, hi = joint_range(side, short, offsets)
            arm = MOTORS[short]["armature"]
            out.append(
                f'{pad}<joint name="{joint_name(side, short)}" axis="{axis}" '
                f'range="{lo:.4f} {hi:.4f}" armature="{arm:.6f}"/>'
            )
        return out

    L = []
    L.append(f'{ind}<body name="thigh_{side}" pos="{fmt(sub(hip, torso_origin))}">')
    L.extend(joints(HIP_JOINTS, ind + "  "))
    L.append(capsule(f"thigh_{side}_geom", "leg", hip, knee, R_THIGH, hip, ind + "  ", MASS_KG["thigh"]))
    L.append(f'{ind}  <body name="shin_{side}" pos="{fmt(sub(knee, hip))}">')
    L.extend(joints(KNEE_JOINTS, ind + "    "))
    L.append(capsule(f"shin_{side}_geom", "leg", knee, shin_end, R_SHIN, knee, ind + "    ", MASS_KG["shin"]))
    L.append(f'{ind}    <body name="foot_{side}" pos="{fmt(sub(ankle, knee))}">')
    L.extend(joints(ANKLE_JOINTS, ind + "      "))
    L.append(box(f"foot_{side}_geom", "foot", foot, ankle, ind + "      ", MASS_KG["foot"]))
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
    L.append(capsule(f"upper_arm_{side}_geom", "arm", shoulder, elbow, R_UPPER_ARM, shoulder, ind + "  ", MASS_KG["upper_arm"]))
    L.append(f'{ind}  <body name="forearm_{side}" pos="{fmt(sub(elbow, shoulder))}">')
    L.append(capsule(f"forearm_{side}_geom", "arm", elbow, hand, R_FOREARM, elbow, ind + "    ", MASS_KG["forearm"]))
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
    x.append(f'  <!-- Same physics settings as mjlab\'s walking task, so training and browser agree. -->')
    x.append(f'  <option timestep="{TIMESTEP}" integrator="implicitfast"/>')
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
    x.append(box("torso_geom", "torso", meshes[TORSO_MESH], torso_origin, "      ", MASS_KG["torso"]))
    x.append("")
    x.append(f'      <body name="head" pos="{fmt(sub(head_pos, torso_origin))}">')
    x.append(box("head_geom", "head", meshes[HEAD_MESH], head_pos, "        ", MASS_KG["head"]))
    x.append("      </body>")
    for side in ("L", "R"):
        x.append("")
        x.extend(arm_xml(side, torso_origin, bones, "      "))
    for side in ("L", "R"):
        x.append("")
        x.extend(leg_xml(side, torso_origin, bones, meshes, "      "))
    x.append("    </body>")
    x.append("  </worldbody>")
    x.append("")
    x.append("  <!-- One motor per leg joint, in the policy's joint order. ctrl = target angle (rad). -->")
    x.append("  <actuator>")
    for n in JOINT_ORDER:
        short = n.split("_", 1)[1].removesuffix("_joint")
        kp, kd = motor_gains(short)
        e = MOTORS[short]["effort"]
        # ctrllimited=false: the target may lie outside the joint limits; force is capped by forcerange.
        x.append(
            f'    <position name="{n}" joint="{n}" kp="{kp:.4f}" kv="{kd:.4f}" '
            f'ctrllimited="false" forcelimited="true" forcerange="{-e:.1f} {e:.1f}"/>'
        )
    x.append("  </actuator>")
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

    # ---- step 4c checks: motors
    act_joint_names = [mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, model.actuator_trnid[a][0]) for a in range(model.nu)]
    short_of = lambda n: n.split("_", 1)[1].removesuffix("_joint")  # noqa: E731
    gains_ok = all(
        abs(model.actuator_gainprm[a][0] - motor_gains(short_of(n))[0]) < 1e-3
        and abs(model.actuator_biasprm[a][1] + motor_gains(short_of(n))[0]) < 1e-3
        and abs(model.actuator_biasprm[a][2] + motor_gains(short_of(n))[1]) < 1e-3
        for a, n in enumerate(act_joint_names)
    )
    force_ok = all(
        model.actuator_forcelimited[a] and abs(model.actuator_forcerange[a][1] - MOTORS[short_of(n)]["effort"]) < 1e-6
        and model.actuator_forcerange[a][0] == -model.actuator_forcerange[a][1]
        for a, n in enumerate(act_joint_names)
    )
    checks += [
        ("12 motors", model.nu == 12, f"got {model.nu}"),
        ("motors are in the policy's joint order", act_joint_names == JOINT_ORDER, ""),
        ("motor gains (kp, kd) match the recipe", gains_ok, ""),
        ("every motor has a torque cap, the same up and down", force_ok, ""),
        ("targets are not clipped to the joint limits", not any(model.actuator_ctrllimited), ""),
        ("physics step is 0.005 s with the implicitfast integrator",
         abs(model.opt.timestep - TIMESTEP) < 1e-9 and model.opt.integrator == mujoco.mjtIntegrator.mjINT_IMPLICITFAST, ""),
    ]

    # ---- step 4b checks: joint limits
    bones, _ = load()
    ranges = {n: model.jnt_range[jid(n)] for n in JOINT_ORDER}
    zero_inside = all(lo <= 0 <= hi for lo, hi in ranges.values())
    limited = all(bool(model.jnt_limited[jid(n)]) for n in JOINT_ORDER)
    checks += [
        ("all 12 joints have limits switched on", limited, ""),
        ("the file's zero pose is inside every limit", zero_inside, ""),
    ]
    for side in ("L", "R"):
        c = LEGS[side]
        off = neutral_offsets(bones[c["hip"]], bones[c["knee"]], bones[c["ankle"]])
        # Put the leg in the neutral pose: straight, vertical, foot flat.
        d = mujoco.MjData(model)
        d.qpos[:] = data.qpos
        for short in ("hip_pitch", "knee", "ankle_pitch"):
            d.qpos[model.jnt_qposadr[jid(joint_name(side, short))]] = off[short]
        mujoco.mj_forward(model, d)
        hip_x = d.xanchor[jid(joint_name(side, "hip_pitch"))][0]
        ankle_x = d.xanchor[jid(joint_name(side, "ankle_pitch"))][0]
        foot_up = d.xmat[bid(f"foot_{side}")].reshape(3, 3)[2, 2]
        checks += [
            (f"{side}: neutral pose has a vertical straight leg", abs(hip_x - ankle_x) < 0.002, f"hip-ankle x offset {hip_x - ankle_x:+.4f} m"),
            (f"{side}: neutral pose has a flat foot", foot_up > 0.999, f"foot up = {foot_up:.4f}"),
        ]
        neutral_inside = all(
            joint_range(side, sh, off)[0] <= off.get(sh, 0.0) <= joint_range(side, sh, off)[1] for sh, _ in HIP_JOINTS + KNEE_JOINTS + ANKLE_JOINTS
        )
        checks.append((f"{side}: neutral pose is inside every limit", neutral_inside, ""))

    # ---- step 4a checks: masses
    total = float(model.body_subtreemass[1])
    com = data.subtree_com[1]  # centre of mass of the whole robot (x forward, y left, z up)
    mass_of = lambda body: float(model.body_mass[bid(body)])  # noqa: E731
    checks += [
        ("total mass matches the table", abs(total - TOTAL_MASS_KG) < 0.01, f"{total:.1f} kg"),
        ("total mass is between 15 and 35 kg", 15 < total < 35, ""),
        ("head is under 8% of the total (light head)", mass_of("head") < 0.08 * total, f"{mass_of('head'):.1f} kg"),
        ("left and right legs weigh the same",
         abs(model.body_subtreemass[bid("thigh_L")] - model.body_subtreemass[bid("thigh_R")]) < 1e-6, ""),
        ("centre of mass is between the hips and the head (0.40 to 0.90 m high)", 0.40 < com[2] < 0.90, f"{com[2]:.2f} m"),
    ]
    foot_x = [float(data.xpos[bid(f"foot_{sd}")][0]) for sd in ("L", "R")]
    toe_x = float(data.geom_xpos[foot_geom][0] + model.geom_size[foot_geom][0])
    heel_x = float(data.geom_xpos[foot_geom][0] - model.geom_size[foot_geom][0])
    checks.append(
        ("centre of mass is above the feet, front to back (toe/heel)", heel_x < com[0] < toe_x,
         f"CoM x {com[0]:+.3f} m, heel {heel_x:+.3f}, toe {toe_x:+.3f}"))

    print(f"\nChecks on {OUT.relative_to(ROOT)}:")
    ok = True
    for label, passed, note in checks:
        ok &= bool(passed)
        print(f"  [{'OK' if passed else 'FAIL'}] {label} {note}")

    print("\n  Joint order (this is the order the policy will use) and limits in the file's own zero pose:")
    for i, n in enumerate(JOINT_ORDER):
        lo, hi = ranges[n]
        print(f"    {i:2d}  {n:26s} axis {expected_axes[n]}   range {lo:+.2f} to {hi:+.2f} rad  ({math.degrees(lo):+.0f} to {math.degrees(hi):+.0f} deg)")
    print("\n  Motors (kp = spring strength, kd = damping, cap = strongest push):")
    for a, n in enumerate(JOINT_ORDER):
        kp, kd = motor_gains(short_of(n))
        print(f"    {a:2d}  {n:26s} kp {kp:6.1f} Nm/rad   kd {kd:5.2f}   cap {MOTORS[short_of(n)]['effort']:5.1f} Nm")
    print(f"\n  shapes: {model.ngeom - 1} + floor, bodies: {model.nbody - 1}, "
          f"total mass: {model.body_subtreemass[1]:.1f} kg")
    if not ok:
        sys.exit("Body check failed - do not build on this file yet.")


def main():
    bones, meshes = load()
    OUT.write_text(build_xml(bones, meshes))
    print(f"Saved {OUT.relative_to(ROOT)}")
    verify()


if __name__ == "__main__":
    main()
