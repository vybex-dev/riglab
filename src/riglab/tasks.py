"""Phase 1, step 8b: the riglab walking task for mjlab.

It starts from mjlab's own velocity task (the one the G1 example uses) and changes only
what is specific to our robot. Registered as "Riglab-Velocity-Flat".
mjlab finds this file by itself through the entry point in pyproject.toml.

Everything marked TUNE is a first guess that we will adjust after watching the robot.
"""

import math
import os

import torch
from mjlab.envs import ManagerBasedRlEnvCfg
from mjlab.envs import mdp as envs_mdp
from mjlab.envs.mdp import dr
from mjlab.envs.mdp.actions import JointPositionActionCfg
from mjlab.managers.event_manager import EventTermCfg
from mjlab.managers.reward_manager import RewardTermCfg
from mjlab.managers.scene_entity_config import SceneEntityCfg
from mjlab.sensor import (
    ContactMatch,
    ContactSensorCfg,
    ObjRef,
    RayCastSensorCfg,
    RingPatternCfg,
    TerrainHeightSensorCfg,
)
from mjlab.tasks.registry import register_mjlab_task
from mjlab.tasks.velocity.config.g1.rl_cfg import unitree_g1_ppo_runner_cfg
from mjlab.tasks.velocity.mdp import UniformVelocityCommandCfg
from mjlab.tasks.velocity.rl import VelocityOnPolicyRunner
from mjlab.tasks.velocity.velocity_env_cfg import make_velocity_env_cfg
from mjlab.utils.noise import UniformNoiseCfg as Unoise

from riglab.ground_grid import RiglabGridPatternCfg
from riglab.robot import get_action_scale, get_riglab_robot_cfg

TASK_ID = "Riglab-Velocity-Flat"
RUN_TASK_ID = "Riglab-Velocity-Flat-Run"
ROUGH_TASK_ID = "Riglab-Velocity-Rough"
SIM2REAL_TASK_ID = "Riglab-Velocity-Rough-Sim2Real"
FOOT_SITES = ("left_foot", "right_foot")
FOOT_GEOMS = ("foot_L_geom", "foot_R_geom")


def _track_yaw_rate(env, command_name: str, std: float) -> torch.Tensor:
    """Reward tight yaw-rate tracking without penalizing slope/stair pitch-roll rocking."""
    asset = env.scene["robot"]
    command = env.command_manager.get_command(command_name)
    assert command is not None
    yaw_err = torch.square(command[:, 2] - asset.data.root_link_ang_vel_b[:, 2])
    return torch.exp(-yaw_err / (std ** 2))


def _make_riglab_env_cfg(rough: bool = False, play: bool = False) -> ManagerBasedRlEnvCfg:
    cfg = make_velocity_env_cfg()

    # --- the robot and the ground ------------------------------------------------
    cfg.scene.entities = {"robot": get_riglab_robot_cfg()}
    assert cfg.scene.terrain is not None
    if rough:
        from riglab.terrains import make_riglab_terrains_cfg

        cfg.scene.terrain.terrain_type = "generator"
        # Improvement runs: RIGLAB_PRACTICE=training/practice_set.json focuses the ground on browser failures.
        # Never in play mode, so the fixed tests and the scorers see the same ground as before.
        practice = None if play else os.environ.get("RIGLAB_PRACTICE")
        cfg.scene.terrain.terrain_generator = make_riglab_terrains_cfg(practice)
        cfg.scene.terrain.max_init_terrain_level = 5
        cfg.sim.njmax = 1500
        cfg.sim.mujoco.ccd_iterations = 500
        cfg.sim.contact_sensor_maxmatch = 500
        cfg.sim.nconmax = None if play else 70
    else:
        cfg.scene.terrain.terrain_type = "plane"
        cfg.scene.terrain.terrain_generator = None
        cfg.sim.njmax = 300
        cfg.sim.mujoco.ccd_iterations = 50
        cfg.sim.contact_sensor_maxmatch = 64
        cfg.sim.nconmax = None
    cfg.viewer.body_name = "torso"

    # --- sensors -----------------------------------------------------------------
    for sensor in cfg.scene.sensors or ():
        if sensor.name == "terrain_scan":  # the 105 ground samples (frozen in policy_spec.json)
            assert isinstance(sensor, RayCastSensorCfg) and isinstance(sensor.frame, ObjRef)
            sensor.frame.name = "torso"
            sensor.pattern = RiglabGridPatternCfg()
            sensor.max_distance = 1.0
        if sensor.name == "foot_height_scan":
            assert isinstance(sensor, TerrainHeightSensorCfg)
            sensor.frame = tuple(ObjRef(type="site", name=s, entity="robot") for s in FOOT_SITES)
            sensor.pattern = RingPatternCfg.single_ring(radius=0.03, num_samples=6)

    feet_ground = ContactSensorCfg(
        name="feet_ground_contact",
        primary=ContactMatch(mode="subtree", pattern=r"^(foot_L|foot_R)$", entity="robot"),
        secondary=ContactMatch(mode="body", pattern="terrain"),
        fields=("found", "force"),
        reduce="netforce",
        num_slots=1,
        track_air_time=True,
    )
    cfg.scene.sensors = (cfg.scene.sensors or ()) + (feet_ground,)

    # --- observations ------------------------------------------------------------
    # mjlab divides ground samples by the sensor range (it was 5 m). Ours are raw metres,
    # as frozen in policy_spec.json, so the scale is 1. The G1 noise (+-10 cm) would hide
    # our 3-8 cm stairs, so it is reduced to +-1 cm.   TUNE
    for group in ("actor", "critic"):
        cfg.observations[group].terms["height_scan"].scale = 1.0
    cfg.observations["actor"].terms["height_scan"].noise = Unoise(n_min=-0.01, n_max=0.01)

    # --- actions: target = default pose + action_scale * action -------------------
    joint_pos_action = cfg.actions["joint_pos"]
    assert isinstance(joint_pos_action, JointPositionActionCfg)
    joint_pos_action.scale = get_action_scale()

    # --- the speed command (step 7c ranges) --------------------------------------
    twist = cfg.commands["twist"]
    assert isinstance(twist, UniformVelocityCommandCfg)
    twist.ranges.lin_vel_x = (-0.5, 1.0)
    twist.ranges.lin_vel_y = (-0.3, 0.3)
    twist.ranges.ang_vel_z = (-0.5, 0.5)
    if rough:
        twist.ranges.lin_vel_x = (0.0, 1.0)  # tests never ask for backward walking
    twist.viz.z_offset = 0.9

    # --- randomisation (names of our parts) --------------------------------------
    cfg.events["foot_friction"].params["asset_cfg"].geom_names = FOOT_GEOMS
    cfg.events["base_com"].params["asset_cfg"].body_names = ("torso",)
        # random body weight, about 0.8x to 1.2x (inertia changes with it)   TUNE
    cfg.events["body_mass"] = EventTermCfg(
        mode="startup",
        func=dr.pseudo_inertia,
        params={"asset_cfg": SceneEntityCfg("robot"), "alpha_range": (-0.1, 0.1)},

    )
        # random motor strength, 0.8x to 1.2x of each joint's torque limit   TUNE
    cfg.events["motor_strength"] = EventTermCfg(
        mode="startup",
        func=dr.effort_limits,
        params={"asset_cfg": SceneEntityCfg("robot"), "effort_limit_range": (0.8, 1.2)},
    )

    # --- rewards -----------------------------------------------------------------
    cfg.rewards["pose"].params["std_standing"] = {".*": 0.05}
    cfg.rewards["pose"].params["std_walking"] = {  # numbers copied from mjlab's G1   TUNE
        r".*hip_pitch.*": 0.3, r".*hip_roll.*": 0.15, r".*hip_yaw.*": 0.15,
        r".*knee.*": 0.35, r".*ankle_pitch.*": 0.25, r".*ankle_roll.*": 0.1,
    }
    cfg.rewards["pose"].params["std_running"] = {
        r".*hip_pitch.*": 0.5, r".*hip_roll.*": 0.2, r".*hip_yaw.*": 0.2,
        r".*knee.*": 0.6, r".*ankle_pitch.*": 0.35, r".*ankle_roll.*": 0.15,
    }
    cfg.rewards["upright"].params["asset_cfg"].body_names = ("torso",)
    cfg.rewards["body_ang_vel"].params["asset_cfg"].body_names = ("torso",)
    cfg.rewards["body_ang_vel"].weight = -0.05
    cfg.rewards["air_time"].weight = 0.5  # TUNE: small step-rhythm reward, like the Walking clip
    for name in ("foot_clearance", "foot_slip"):
        cfg.rewards[name].params["asset_cfg"].site_names = FOOT_SITES
    # The G1 lifts its feet 10 cm. Our legs are about half as long.   TUNE
    target_clearance = 0.075 if rough else 0.05
    cfg.rewards["foot_clearance"].params["target_height"] = target_clearance
    cfg.rewards["foot_swing_height"].params["target_height"] = target_clearance
    if rough:
        # Stop the policy from parking at slow commands or curving sideways off steep hills.
        cfg.rewards["track_linear_velocity"].weight = 3.0
        cfg.rewards["track_linear_velocity"].params["std"] = math.sqrt(0.15)
        cfg.rewards["track_yaw_rate"] = RewardTermCfg(
            func=_track_yaw_rate,
            weight=1.5,
            params={"command_name": "twist", "std": 0.15},
        )
        cfg.rewards["air_time"].params["command_threshold"] = 0.2
        cfg.rewards["foot_clearance"].weight = -1.0
    cfg.rewards.pop("angular_momentum", None)  # needs a sensor our body does not have

    # --- curriculum & bounds -----------------------------------------------------
    cfg.curriculum.pop("command_vel", None)  # it would overwrite our command ranges
    if not rough:
        cfg.terminations.pop("out_of_terrain_bounds", None)
        cfg.curriculum.pop("terrain_levels", None)

    # --- play mode (watching a trained policy) -----------------------------------
    if play:
        cfg.episode_length_s = int(1e9)
        cfg.observations["actor"].enable_corruption = False
        cfg.events.pop("push_robot", None)
        if rough:
            cfg.terminations.pop("out_of_terrain_bounds", None)
            cfg.curriculum = {}
            cfg.events["randomize_terrain"] = EventTermCfg(
                func=envs_mdp.randomize_terrain, mode="reset", params={}
            )
            if cfg.scene.terrain and cfg.scene.terrain.terrain_generator:
                cfg.scene.terrain.terrain_generator.curriculum = False
                cfg.scene.terrain.terrain_generator.num_cols = 5
                cfg.scene.terrain.terrain_generator.num_rows = 5

    return cfg


def riglab_flat_env_cfg(play: bool = False) -> ManagerBasedRlEnvCfg:
    """Flat walking task."""
    return _make_riglab_env_cfg(rough=False, play=play)


def riglab_rough_env_cfg(play: bool = False) -> ManagerBasedRlEnvCfg:
    """Phase 3: terrain task (flat + slopes to 15 deg + stairs 3-8 cm + rough + mountain)."""
    return _make_riglab_env_cfg(rough=True, play=play)


def riglab_flat_run_env_cfg(play: bool = False) -> ManagerBasedRlEnvCfg:
    """Phase 2, step 5: flat walking + running up to 2.0 m/s (resumed from walking)."""
    cfg = riglab_flat_env_cfg(play=play)
    twist = cfg.commands["twist"]
    assert isinstance(twist, UniformVelocityCommandCfg)
    twist.ranges.lin_vel_x = (-0.5, 2.0)
    return cfg


def riglab_rough_sim2real_env_cfg(play: bool = False) -> ManagerBasedRlEnvCfg:
    """Asymmetric actor-critic rough task for hardware deployment (v2 candidate).

    - Critic keeps privileged exact `base_lin_vel`, unbiased `joint_pos`, and full 105-ray `height_scan`.
    - Actor drops oracle `base_lin_vel`, uses a 5-step proprioceptive history + sensor lag (0..40 ms),
      and replaces the 360-degree terrain scan with a forward-only depth frustum (`x >= 0.15 m`)
      with +-3 cm range noise.
    """
    cfg = _make_riglab_env_cfg(rough=True, play=play)
    # Forward-only sensor for the actor while keeping full terrain_scan for the critic.
    forward_scan = RayCastSensorCfg(
        name="forward_terrain_scan",
        frame=ObjRef(type="body", name="torso", entity="robot"),
        ray_alignment="yaw",
        pattern=RiglabGridPatternCfg(forward_only=True),
        max_distance=1.0,
        exclude_parent_body=True,
        include_geom_groups=(0,),
    )
    cfg.scene.sensors = (cfg.scene.sensors or ()) + (forward_scan,)

    actor = cfg.observations["actor"]
    actor.terms.pop("base_lin_vel", None)  # no oracle velocity on real hardware
    for term_name in ("base_ang_vel", "projected_gravity", "joint_pos", "joint_vel", "actions"):
        term = actor.terms[term_name]
        term.history_length = 5
        term.delay_min_lag = 0
        term.delay_max_lag = 2  # 0..40 ms sensor latency
    scan_term = actor.terms["height_scan"]
    scan_term.params = {"sensor_name": "forward_terrain_scan"}
    scan_term.noise = Unoise(n_min=-0.03, n_max=0.03)
    scan_term.delay_min_lag = 0
    scan_term.delay_max_lag = 2
    return cfg


def riglab_ppo_runner_cfg():
    cfg = unitree_g1_ppo_runner_cfg()  # same PPO settings that work for the G1
    cfg.experiment_name = "riglab_velocity"
    return cfg


register_mjlab_task(
    task_id=TASK_ID,
    env_cfg=riglab_flat_env_cfg(),
    play_env_cfg=riglab_flat_env_cfg(play=True),
    rl_cfg=riglab_ppo_runner_cfg(),
    runner_cls=VelocityOnPolicyRunner,
)

register_mjlab_task(
    task_id=RUN_TASK_ID,
    env_cfg=riglab_flat_run_env_cfg(),
    play_env_cfg=riglab_flat_run_env_cfg(play=True),
    rl_cfg=riglab_ppo_runner_cfg(),
    runner_cls=VelocityOnPolicyRunner,
)

register_mjlab_task(
    task_id=ROUGH_TASK_ID,
    env_cfg=riglab_rough_env_cfg(),
    play_env_cfg=riglab_rough_env_cfg(play=True),
    rl_cfg=riglab_ppo_runner_cfg(),
    runner_cls=VelocityOnPolicyRunner,
)

register_mjlab_task(
    task_id=SIM2REAL_TASK_ID,
    env_cfg=riglab_rough_sim2real_env_cfg(),
    play_env_cfg=riglab_rough_sim2real_env_cfg(play=True),
    rl_cfg=riglab_ppo_runner_cfg(),
    runner_cls=VelocityOnPolicyRunner,
)
