# Known limitations

What was tried and rejected, with numbers, is in the [Failure ledger](/failure-ledger).

- The policy is trained for **forward walking up to 1.0 m/s** on the ranges above. It is not expected to handle terrain outside them, and the app clamps requests accordingly.
- The mountain climb succeeds in roughly four of five cases, not nine of ten.
- The AI estimates sizes from text and photos; photos in particular give rough numbers. The app shows what it changed so you can judge.
- In Room safety the room is a flat rectangle, people ignore the robot, and the pilot can only set forward speed and turn rate. The NAIVE vs CAREFUL result describes this simulation, not real pedestrians.
- Custom courses may go past the trained range (they are badged); crashes there often mean `beyond_robot`, not a bug.
- The arms carry weight but do not collide with anything, and there is no self-collision.
- This is a simulation of a simulated robot. Nothing here has been run on hardware. The Simulator's **Sim-to-Real** section and `cd web && npm run test:sim2real` let you test the v1 policy without oracle velocity or behind-torso raycasts (using stance-foot kinematic velocity + forward-only depth map + IMU/encoder noise + motor lag), and `Riglab-Velocity-Rough-Sim2Real` provides an asymmetric actor-critic training task for future hardware-oriented policies.
