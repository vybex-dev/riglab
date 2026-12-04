"""Phase 1, step 8a/8b: teach mjlab about the riglab robot.

Two parts:
  1. get_spec()            plain MuJoCo. Loads body/riglab.xml and makes it "mjlab-ready".
  2. get_riglab_robot_cfg() the mjlab description of the robot (needs mjlab installed).

body/riglab.xml itself is NOT changed. We edit a copy in memory every time.
"""

import json
from pathlib import Path

import mujoco

ROOT = Path(__file__).resolve().parents[2]  # repo root (this file is src/riglab/robot.py)
BODY_XML = ROOT / "body" / "riglab.xml"
POLICY_SPEC = ROOT / "body" / "policy_spec.json"


def get_spec() -> mujoco.MjSpec:
    spec = mujoco.MjSpec.from_file(str(BODY_XML))

    # 1. mjlab builds its own floor, light and sky. Remove ours so they do not clash.
    spec.delete(spec.geom("floor"))
    for light in list(spec.lights):
        spec.delete(light)
    spec.delete(spec.material("grid"))
    spec.delete(spec.texture("grid"))
    # NOTE: we KEEP the <actuator> block. mjlab wraps it as-is, so the motor order
    # and strengths come from riglab.xml and nothing is typed twice.

    # 2. An "IMU" at the torso's origin. These two sensors are what the policy reads
    #    for base_lin_vel and base_ang_vel (both in the torso's own axes).
    torso = spec.body("torso")
    torso.add_site(name="imu", pos=[0, 0, 0], size=[0.01, 0, 0])
    spec.add_sensor(name="imu_lin_vel", type=mujoco.mjtSensor.mjSENS_VELOCIMETER,
                    objtype=mujoco.mjtObj.mjOBJ_SITE, objname="imu")
    spec.add_sensor(name="imu_ang_vel", type=mujoco.mjtSensor.mjSENS_GYRO,
                    objtype=mujoco.mjtObj.mjOBJ_SITE, objname="imu")

    # 3. A site on the sole of each foot (rewards use it to measure foot height and sliding).
    for side, body_name in (("left", "foot_L"), ("right", "foot_R")):
        body = spec.body(body_name)
        geom = body.first_geom()
        sole = [geom.pos[0], geom.pos[1], geom.pos[2] - geom.size[2]]  # bottom of the foot box
        body.add_site(name=f"{side}_foot", pos=sole, size=[0.01, 0, 0])

    # 4. The ground-scan rays only look at geoms in group 0 (that is where mjlab puts the
    #    terrain). Move every robot geom to group 1 so the rays never hit the robot's own legs.
    for geom in spec.geoms:
        geom.group = 1

    return spec


def get_riglab_robot_cfg():
    """The mjlab description of the robot. Imports mjlab only when called."""
    from mjlab.actuator.xml_actuator import XmlActuatorCfg
    from mjlab.entity import EntityArticulationInfoCfg, EntityCfg
    from mjlab.utils.spec_config import CollisionCfg

    policy = json.loads(POLICY_SPEC.read_text())
    default_joint_pos = {j["name"]: j["default_pos_rad"] for j in policy["action"]["joints"]}

    init_state = EntityCfg.InitialStateCfg(
        pos=(0.0, 0.0, policy["default_pose"]["torso_start_z_m"]),
        joint_pos=default_joint_pos,
        joint_vel={".*": 0.0},
    )

    # Which parts touch the ground. Arms and everything else: no collisions.
    # Feet get full friction (condim 3); other parts are frictionless (condim 1), like mjlab's G1.
    feet = r"^foot_[LR]_geom$"
    collision = CollisionCfg(
        geom_names_expr=(r"^(torso|head|thigh_[LR]|shin_[LR]|foot_[LR])_geom$",),
        contype=0,
        conaffinity=1,
        condim={feet: 3, ".*": 1},
        priority={feet: 1, ".*": 0},
        friction={feet: (0.6,)},
    )

    return EntityCfg(
        init_state=init_state,
        collisions=(collision,),
        spec_fn=get_spec,
        articulation=EntityArticulationInfoCfg(
            actuators=(XmlActuatorCfg(target_names_expr=(r".*_joint",)),),
            soft_joint_pos_limit_factor=0.9,
        ),
    )


def get_action_scale() -> dict[str, float]:
    """Per-joint action scale, straight from policy_spec.json."""
    policy = json.loads(POLICY_SPEC.read_text())
    return {j["name"]: j["action_scale"] for j in policy["action"]["joints"]}
