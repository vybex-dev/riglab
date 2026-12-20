# The robot

The physics body is **generated from measurements** of a visual model (`RobotExpressive.glb`), scaled to 1.2 m. It is made of boxes and capsules with six joints per leg, and uses the same joint names and ordering as the Unitree G1 in mjlab so existing joint-matching settings carry over.

<div align="center">
  <img src="/riglab_check.png" alt="riglab physics body, front and side view" width="720">
</div>

| | |
|---|---|
| Height | 1.2 m |
| Actuated joints | 12 (per leg: hip pitch, hip roll, hip yaw, knee, ankle pitch, ankle roll) |
| Physics step | 5 ms (200 Hz), implicit-fast integrator |
| Policy rate | 50 Hz (decimation 4) |
| Action | `target_angle = default_pos + action_scale × action` |
| Observation | 153 values: base linear velocity (3), angular velocity (3), projected gravity (3), joint positions (12), joint velocities (12), last action (12), command (3), height scan (105) |
| Height scan | 105 ground samples on a 15 × 7 grid at 10 cm spacing, centred on the torso, heading-aligned, in metres |
| Command | forward, sideways, turn rate |

The full contract between the simulator and the browser lives in [`body/policy_spec.json`](https://github.com/vybex-dev/riglab/blob/main/body/policy_spec.json). Change it and you change the policy's inputs, so treat it as frozen.
