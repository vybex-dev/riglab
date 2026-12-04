"""Phase 1, step 7e: write the one file that freezes the policy's inputs and outputs.

Run from the repo root:
    uv run python body/make_policy_spec.py

It reads riglab.xml and the reference recipes next to it, then writes
    body/policy_spec.json               (Kaggle training reads this)
    web/public/models/policy_spec.json  (the browser reads this copy)
Do not edit the JSON by hand: change the Python, run this again, commit both.
"""

import json
from pathlib import Path

import mujoco

import ground_samples
import print_policy_inputs as inputs

HERE = Path(__file__).resolve().parent
XML = HERE / "riglab.xml"
DECIMATION = 4

# Command ranges (step 7c). The format is frozen; the ranges may grow later.
COMMAND = [
    {"name": "forward", "unit": "m/s", "train_min": -0.5, "train_max": 1.0, "later_max": 2.0},
    {"name": "sideways", "unit": "m/s", "train_min": -0.3, "train_max": 0.3, "later_max": 0.3},
    {"name": "turn", "unit": "rad/s", "train_min": -0.5, "train_max": 0.5, "later_max": 0.5},
]


def main():
    model = mujoco.MjModel.from_xml_path(str(XML))
    data = mujoco.MjData(model)
    inputs.reset_to_default_pose(model, data)

    joints = []
    for i in range(model.nu):
        joint_id = model.actuator_trnid[i, 0]
        kp = float(model.actuator_gainprm[i, 0])
        force = float(model.actuator_forcerange[i, 1])
        joints.append({
            "index": i,
            "name": mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, joint_id),
            "default_pos_rad": round(float(inputs.DEFAULT_JOINT_POS[i]), 6),
            "action_scale": round(0.25 * force / kp, 6),
            "range_rad": [round(float(v), 4) for v in model.jnt_range[joint_id]],
            "kp": round(kp, 4),
            "kv": round(float(model.actuator_biasprm[i, 2] * -1), 4),
            "force_limit_nm": force,
        })

    terms, start = [], 0
    for name, size in inputs.OBS_TERMS:
        terms.append({"name": name, "start": start, "size": size})
        start += size

    spec = {
        "spec_version": 1,
        "mujoco_version": mujoco.__version__,
        "body_file": "riglab.xml",
        "control": {
            "physics_timestep_s": model.opt.timestep,
            "decimation": DECIMATION,
            "policy_rate_hz": round(1 / (model.opt.timestep * DECIMATION)),
        },
        "action": {
            "size": model.nu,
            "rule": "target_angle = default_pos_rad + action_scale * action",
            "joints": joints,
        },
        "default_pose": {
            "theta_rad": inputs.DEFAULT_POSE_THETA,
            "torso_start_z_m": round(float(data.qpos[2]), 4),
        },
        "observation": {
            "total": start,
            "terms": terms,
            "notes": {
                "base_lin_vel": "world velocity rotated into torso axes (x forward, y left, z up)",
                "base_ang_vel": "free-joint angular velocity, already in torso axes",
                "projected_gravity": "[0,0,-1] rotated into torso axes; upright = [0,0,-1]",
                "joint_pos": "joint angle minus default_pos_rad",
                "last_action": "the raw action vector sent one decision ago",
            },
        },
        "command": {"order": COMMAND},
        "ground_samples": {
            "count": ground_samples.N_SAMPLES,
            "x_m": [float(v) for v in ground_samples.GRID_X],
            "y_m": [float(v) for v in ground_samples.GRID_Y],
            "order": "for each x (back to front), for each y (right to left)",
            "frame": "centred on torso, turns with heading (yaw), does not tilt",
            "value": "distance from torso height straight down to ground, metres",
            "max_distance_m": ground_samples.MAX_DISTANCE,
        },
    }

    text = json.dumps(spec, indent=2) + "\n"
    (HERE / "policy_spec.json").write_text(text)
    web_models = HERE.parent / "web" / "public" / "models"
    if web_models.exists():
        (web_models / "policy_spec.json").write_text(text)
    print(f"wrote policy_spec.json: {spec['observation']['total']} inputs, "
          f"{spec['action']['size']} outputs, {spec['control']['policy_rate_hz']} Hz, "
          f"torso start z = {spec['default_pose']['torso_start_z_m']} m")


if __name__ == "__main__":
    main()
