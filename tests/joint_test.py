"""Phase 1, step 5c: move one joint at a time, in plain MuJoCo.

Run from the repo root:
    uv run python tests/joint_test.py            # numbers only
    uv run mjpython tests/joint_test.py --view   # also watch it in the viewer (Mac)

The robot is held in the air (torso pinned 0.5 m up, gravity off) so the legs hang free and
nothing but the one joint we are testing can matter. For each of the 12 leg joints, in turn:

  1. Tell its motor "go a bit positive", wait, and see where the joint ended up and which way
     the foot moved.
  2. Tell it "go a bit negative", wait, and check the foot moved the OTHER way.
  3. Tell it "go 0.2 rad (about 11 deg) past your limit" in both directions, and check the joint
     stops at its limit. (MuJoCo limits are soft, like a very stiff spring, so a joint may sink
     a little past; the harder it is pushed, the further. We allow 2 degrees.)

While one joint moves, the other eleven are told to stay at 0 and must not wander off.

This answers: does each joint turn the way we expect? (right axis, right sign, right limits).
Strength under gravity was already checked in step 5b, so gravity is off here on purpose.
"""

import sys
import time
from pathlib import Path

import mujoco
import numpy as np

XML = Path(__file__).resolve().parent.parent / "body" / "riglab.xml"
HOLD = 1.5  # seconds to let each command settle
LIFT = 0.5  # metres: how high the torso is held, so the feet never touch the floor
STEP_RAD = 0.3  # how far to ask a joint to go (shrunk to half the limit for tight joints)
PAST = 0.2  # "push this far (radians) beyond the limit": a hard push, but not absurd

# What we expect to see when a joint turns POSITIVE. Left and right legs share the same axes,
# so the same rule works for both.  (which point on the foot to watch, which world direction
# it should move along, and the sign of that movement)
#   world x = forward (the way the toes point), y = left, z = up
EXPECT = {
    "hip_pitch_joint": ("toe", 0, -1, "toe swings BACKWARD (leg goes back)"),
    "hip_roll_joint": ("toe", 1, +1, "toe moves to the LEFT"),
    "hip_yaw_joint": ("toe", 1, +1, "toe turns LEFT (counter-clockwise from above)"),
    "knee_joint": ("toe", 0, -1, "foot swings BACKWARD (heel toward the bottom)"),
    "ankle_pitch_joint": ("toe", 2, -1, "toe tips DOWN"),
    "ankle_roll_joint": ("left_edge", 2, +1, "left edge of the foot goes UP"),
}
AXIS = "xyz"

model = mujoco.MjModel.from_xml_path(str(XML))
model.opt.gravity[:] = 0.0  # see the docstring: we test the joint, not the strength

data = mujoco.MjData(model)
mujoco.mj_resetData(model, data)
data.qpos[2] += LIFT
START_POSE = data.qpos[:7].copy()  # torso position + orientation we keep pinning to
mujoco.mj_forward(model, data)

view = "--view" in sys.argv


def probe(joint_name):
    """World position of the point on this leg's foot that we watch (toe tip or left edge)."""
    side = "L" if joint_name.startswith("left_") else "R"
    which = EXPECT[joint_name.split("_", 1)[1]][0]
    g = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, f"foot_{side}_geom")
    half = model.geom_size[g]
    local = np.array([half[0], 0, 0]) if which == "toe" else np.array([0, half[1], 0])
    return data.geom_xpos[g] + data.geom_xmat[g].reshape(3, 3) @ local


def run_for(seconds, viewer=None):
    """Advance physics, keeping the torso pinned in the air."""
    for _ in range(int(seconds / model.opt.timestep)):
        mujoco.mj_step(model, data)
        data.qpos[:7] = START_POSE
        data.qvel[:6] = 0.0
        if viewer is not None:
            mujoco.mj_forward(model, data)
            viewer.sync()
            time.sleep(model.opt.timestep)
    mujoco.mj_forward(model, data)


def angles():
    """Current angle (rad) of each of the 12 leg joints, in motor order."""
    return np.array([data.qpos[model.jnt_qposadr[model.actuator_trnid[a][0]]] for a in range(model.nu)])


def command(act, target):
    data.ctrl[:] = 0.0  # everyone else: stay at 0
    data.ctrl[act] = target


def move(act, target, viewer, joint, neutral):
    """Ask joint `act` to go to `target`, settle, return (angle reached, probe movement
    away from the neutral pose, biggest angle among the other joints)."""
    command(act, target)
    run_for(HOLD, viewer)
    reached = angles()
    others = np.delete(reached, act)
    return float(reached[act]), probe(joint) - neutral, float(np.abs(others).max())


rows = []
viewer_cm = None
if view:
    from mujoco import viewer as mj_viewer

    viewer_cm = mj_viewer.launch_passive(model, data)
    viewer = viewer_cm.__enter__()
else:
    viewer = None

try:
    for act in range(model.nu):
        if viewer is not None and not viewer.is_running():
            break
        j = model.actuator_trnid[act][0]
        name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, j)
        lo, hi = (float(v) for v in model.jnt_range[j])
        _, axis, sign, words = EXPECT[name.split("_", 1)[1]]

        up_target = min(STEP_RAD, 0.5 * hi)
        down_target = max(-STEP_RAD, 0.5 * lo)

        # Start every joint from the same clean place: all joints at 0, legs hanging.
        mujoco.mj_resetData(model, data)
        data.qpos[2] += LIFT
        mujoco.mj_forward(model, data)

        neutral = probe(name).copy()  # where the watched point sits with every joint at 0

        up_got, up_move, up_drift = move(act, up_target, viewer, name, neutral)
        down_got, down_move, down_drift = move(act, down_target, viewer, name, neutral)
        hi_got, _, _ = move(act, hi + PAST, viewer, name, neutral)
        lo_got, _, _ = move(act, lo - PAST, viewer, name, neutral)
        command(act, 0.0)

        rows.append(
            dict(
                name=name, words=words, axis=axis, sign=sign, lo=lo, hi=hi,
                up_target=up_target, up_got=up_got, up_move=float(up_move[axis]),
                down_target=down_target, down_got=down_got, down_move=float(down_move[axis]),
                drift=max(up_drift, down_drift), hi_got=hi_got, lo_got=lo_got,
            )
        )
finally:
    if viewer_cm is not None:
        viewer_cm.__exit__(None, None, None)

print("What each joint did (angles in degrees, foot movement in centimetres)\n")
print(f"  {'joint':24s} {'asked':>6s} {'got':>6s} {'foot':>6s}   {'asked':>6s} {'got':>6s} {'foot':>6s}   {'limits in file':>14s} {'pushed to':>11s}  others")
print(f"  {'':24s} {'--- positive ---':>20s}   {'--- negative ---':>20s}   {'(lo / hi)':>14s} {'(lo / hi)':>11s}  drift")
for r in rows:
    d = np.degrees
    print(
        f"  {r['name']:24s} {d(r['up_target']):+6.1f} {d(r['up_got']):+6.1f} {r['up_move'] * 100:+6.1f}   "
        f"{d(r['down_target']):+6.1f} {d(r['down_got']):+6.1f} {r['down_move'] * 100:+6.1f}   "
        f"{d(r['lo']):+7.1f}/{d(r['hi']):+6.1f} {d(r['lo_got']):+6.1f}/{d(r['hi_got']):+5.1f}  {d(r['drift']):4.1f}"
    )
print("\n  'foot' = how far the watched point moved along x, y or z (listed below). x = forward, y = left, z = up,")
print("  so a minus sign means backward, right or down. A positive turn should give the sign shown; a negative turn the opposite.")
print("  Expected when POSITIVE:")
seen = set()
for r in rows:
    key = r["name"].split("_", 1)[1]
    if key not in seen:
        seen.add(key)
        print(f"    {key:18s} {AXIS[r['axis']]} {'+' if r['sign'] > 0 else '-'}   {r['words']}")

TOL_ANGLE = np.radians(1.0)  # joint must reach its target within 1 degree
MIN_MOVE = 0.004  # foot must move at least 4 mm the right way
TOL_LIMIT = np.radians(2.0)  # soft limits may give a little; allow 2 degrees
TOL_DRIFT = np.radians(1.0)  # the other 11 joints may move at most 1 degree

checks = [
    ("every joint reaches the angle it was asked for (within 1 deg), both ways",
     all(abs(r["up_got"] - r["up_target"]) < TOL_ANGLE and abs(r["down_got"] - r["down_target"]) < TOL_ANGLE for r in rows)),
    ("a positive turn moves the foot the expected way (at least 4 mm)",
     all(r["sign"] * r["up_move"] > MIN_MOVE for r in rows)),
    ("a negative turn moves the foot the opposite way (at least 4 mm)",
     all(-r["sign"] * r["down_move"] > MIN_MOVE for r in rows)),
    ("pushed past a limit, every joint stops at that limit (within 2 deg)",
     all(abs(r["hi_got"] - r["hi"]) < TOL_LIMIT and abs(r["lo_got"] - r["lo"]) < TOL_LIMIT for r in rows)),
    ("the other 11 joints stay put while one moves (under 1 deg)",
     all(r["drift"] < TOL_DRIFT for r in rows)),
    ("all 12 joints were tested", len(rows) == model.nu),
]
print()
failed = False
for name, ok in checks:
    print(f"  [{'OK' if ok else 'FAIL'}] {name}")
    failed = failed or not ok
sys.exit(1 if failed else 0)
