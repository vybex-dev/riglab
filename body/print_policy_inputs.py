"""Phase 1, step 7b: build the policy's INPUT list from plain MuJoCo and print it.

Run from the repo root:
    uv run python body/print_policy_inputs.py

This file is the "reference recipe". Later the browser (TypeScript) must produce
exactly the same numbers in exactly the same order. The model must have been
prepared with ground_samples.prepare_model() first.
"""

from pathlib import Path

import mujoco
import numpy as np

import ground_samples  # step 7d, lives next to this file

XML = Path(__file__).resolve().parent / "riglab.xml"
N_JOINTS = 12  # the 12 leg joints, same order as the motors

# The input list, in order. (name, how many numbers)
OBS_TERMS = [
    ("base_lin_vel", 3),       # how fast the torso moves: forward, left, up (torso's own axes)
    ("base_ang_vel", 3),       # how fast the torso spins: roll, pitch, yaw (torso's own axes)
    ("projected_gravity", 3),  # which way "down" is, in the torso's own axes
    ("joint_pos", N_JOINTS),   # each joint angle minus its default angle
    ("joint_vel", N_JOINTS),   # each joint's speed
    ("last_action", N_JOINTS), # what the policy sent out one decision ago
    ("command", 3),            # wanted speed: forward, sideways, turning
    ("height_scan", ground_samples.N_SAMPLES),  # 105 ground samples around the torso (step 7d)
]

# Default standing pose (step 7e): a slight crouch, feet flat. For each leg:
#   hip pitch = -t, knee = +2t, ankle pitch = -t   (thigh forward, shin back, foot level)
# The policy's action is a CHANGE from this pose. Never change it after training starts.
DEFAULT_POSE_THETA = 0.25  # radians
DEFAULT_JOINT_POS = np.zeros(N_JOINTS)
for _side in (0, 6):  # left leg joints are outputs 0-5, right leg 6-11
    DEFAULT_JOINT_POS[_side + 0] = -DEFAULT_POSE_THETA  # hip pitch
    DEFAULT_JOINT_POS[_side + 3] = 2 * DEFAULT_POSE_THETA  # knee
    DEFAULT_JOINT_POS[_side + 4] = -DEFAULT_POSE_THETA  # ankle pitch


def lowest_foot_z(model, data):
    """Height of the lowest corner of either foot box (0 = touching the floor)."""
    lowest = np.inf
    for name in ("foot_L_geom", "foot_R_geom"):
        g = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, name)
        centre = data.geom_xpos[g]
        rot = data.geom_xmat[g].reshape(3, 3)
        for sx in (-1, 1):
            for sy in (-1, 1):
                for sz in (-1, 1):
                    corner = centre + rot @ (np.array([sx, sy, sz]) * model.geom_size[g])
                    lowest = min(lowest, corner[2])
    return float(lowest)


def reset_to_default_pose(model, data):
    """Put the joints in the default pose and lower the torso until the feet just touch."""
    mujoco.mj_resetData(model, data)
    data.qpos[7 : 7 + N_JOINTS] = DEFAULT_JOINT_POS
    mujoco.mj_forward(model, data)
    data.qpos[2] -= lowest_foot_z(model, data)
    mujoco.mj_forward(model, data)


def build_observation(model, data, last_action, command):
    """Return one flat list of numbers, in the order of OBS_TERMS."""
    # Rotation matrix of the torso: turns torso-axes vectors into world-axes vectors.
    rot = np.zeros(9)
    mujoco.mju_quat2Mat(rot, data.qpos[3:7])
    rot = rot.reshape(3, 3)

    # Free joint: qvel[0:3] is linear speed in WORLD axes, qvel[3:6] spin in TORSO axes.
    base_lin_vel = rot.T @ data.qvel[0:3]  # world -> torso axes
    base_ang_vel = data.qvel[3:6].copy()
    projected_gravity = rot.T @ np.array([0.0, 0.0, -1.0])

    joint_pos = data.qpos[7 : 7 + N_JOINTS] - DEFAULT_JOINT_POS
    joint_vel = data.qvel[6 : 6 + N_JOINTS]

    parts = [base_lin_vel, base_ang_vel, projected_gravity, joint_pos, joint_vel,
             np.asarray(last_action), np.asarray(command),
             ground_samples.ground_samples(model, data)]
    return np.concatenate(parts)


if __name__ == "__main__":
    model = ground_samples.load_model()
    data = mujoco.MjData(model)
    reset_to_default_pose(model, data)

    # Check: the 12 joints after the free joint really are our 12 motors, in motor order.
    for i in range(model.nu):
        joint_id = model.actuator_trnid[i, 0]
        assert model.jnt_qposadr[joint_id] == 7 + i, "joint order does not match motor order"
    print("joint order check: OK (qpos order = motor order)\n")

    obs = build_observation(model, data, last_action=np.zeros(N_JOINTS), command=[0.5, 0.0, 0.0])
    print(f"total inputs so far: {len(obs)}\n")
    start = 0
    for name, size in OBS_TERMS:
        values = np.array2string(obs[start : start + size], precision=3, suppress_small=True, threshold=8)
        print(f"{start:>3}-{start + size - 1:<3} {name:<18} {values}")
        start += size
