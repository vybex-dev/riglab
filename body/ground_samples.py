"""Phase 1, step 7d: the ground samples ("height scan") in plain MuJoCo.

Run from the repo root:
    uv run python body/ground_samples.py           # flat ground
    uv run python body/ground_samples.py --step    # add a 8 cm step ahead, to see it change

A grid of 15 x 7 invisible rays points straight down from the torso's height.
Each sample = distance from the torso down to the ground, in metres (max 1.0).
The grid turns with the robot's heading (yaw) but does NOT tilt with its body.
"""

import sys
from pathlib import Path

import mujoco
import numpy as np

XML = Path(__file__).resolve().parent / "riglab.xml"

# --- the frozen grid -------------------------------------------------------
GRID_X = np.round(np.arange(-0.4, 1.0 + 1e-9, 0.1), 3)  # 15 values: behind -> ahead
GRID_Y = np.round(np.arange(-0.3, 0.3 + 1e-9, 0.1), 3)  # 7 values: right -> left
MAX_DISTANCE = 1.0  # no ground found within 1 m (a cliff edge) reads as 1.0
N_SAMPLES = len(GRID_X) * len(GRID_Y)  # 105
TERRAIN_GROUP = 3  # at run time we label every static geom (floor, steps...) as "terrain"
# Order: for each x (back to front), for each y (right to left).


def prepare_model(model):
    """Label all static geoms (the floor and any terrain) so rays ignore the robot."""
    for g in range(model.ngeom):
        if model.geom_bodyid[g] == 0:  # body 0 = the world: floor, steps, slopes
            model.geom_group[g] = TERRAIN_GROUP


def ground_samples(model, data):
    """Return 105 numbers: distance from torso down to the ground at each grid point."""
    pos = data.qpos[0:3]  # torso position (free joint)
    w, x, y, z = data.qpos[3:7]
    yaw = np.arctan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))  # heading only
    c, s = np.cos(yaw), np.sin(yaw)

    geomgroup = np.zeros(6, dtype=np.uint8)
    geomgroup[TERRAIN_GROUP] = 1
    down = np.array([0.0, 0.0, -1.0])
    geomid = np.zeros(1, dtype=np.int32)

    out = np.empty(N_SAMPLES)
    k = 0
    for gx in GRID_X:
        for gy in GRID_Y:
            start = np.array([pos[0] + c * gx - s * gy, pos[1] + s * gx + c * gy, pos[2]])
            dist = mujoco.mj_ray(model, data, start, down, geomgroup, 1, -1, geomid)
            out[k] = MAX_DISTANCE if dist < 0 else min(dist, MAX_DISTANCE)
            k += 1
    return out


def load_model(with_step=False):
    spec = mujoco.MjSpec.from_file(str(XML))
    if with_step:  # an 8 cm high, 40 cm deep step, its front edge 0.5 m ahead of the start
        spec.worldbody.add_geom(
            name="test_step", type=mujoco.mjtGeom.mjGEOM_BOX,
            pos=[0.7, 0, 0.04], size=[0.2, 1.0, 0.04],
        )
    model = spec.compile()
    prepare_model(model)
    return model


if __name__ == "__main__":
    model = load_model(with_step="--step" in sys.argv)
    data = mujoco.MjData(model)
    mujoco.mj_forward(model, data)
    samples = ground_samples(model, data)
    print(f"samples: {len(samples)}   torso height: {data.qpos[2]:.4f} m\n")
    print("rows = distance ahead of torso (m), columns = right ... left\n")
    print("  x \\ y  " + " ".join(f"{gy:6.1f}" for gy in GRID_Y))
    grid = samples.reshape(len(GRID_X), len(GRID_Y))
    for gx, row in zip(GRID_X, grid):
        print(f"  {gx:5.1f}  " + " ".join(f"{v:6.3f}" for v in row))
