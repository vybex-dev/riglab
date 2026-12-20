# Highlights

- **Runs fully client-side.** The physics engine (MuJoCo, compiled to WebAssembly) and the neural-network policy (ONNX Runtime Web) both run in the browser. No GPU server, no install.
- **Trained for hard terrain.** Slopes up to 15°, stairs from 3 to 8 cm, rough rocky ground, and a 1.2 m rocky mountain climb, all learned with PPO in [mjlab](https://github.com/mujocolab/mjlab).
- **Terrain from a sentence or a photo.** An AI reads your description, and plain, auditable code scales it to the robot's size and clamps it to what the robot was trained on. You see every adjustment before the run starts.
- **Honest, reproducible evaluation.** Fixed test sets, a fixed seed and written pass rules. Every number in this README can be re-measured.
- **Three modes.** A hands-on **Simulator** (single challenge, custom course or room safety), a side-by-side **Compare** mode for two policies, and an **Auto agent** that tests a model on every ground and exports one JSON file. See [Modes](/modes).
- **Custom courses.** Chain flat, stairs, slope, mountain and rough pieces, add wet-floor patches, and every crash is triaged into whether the robot needs practice or the course is beyond it. See [Custom courses](/custom-courses).
- **Room safety.** A sentence like "a 6 by 8 m room with 2 tables, 5 chairs and 4 people" becomes a furnished room with people walking through it. Run 20 seeded variations with a NAIVE and a CAREFUL pilot and read a collision report. See [Room safety](/room-safety).
- **Bring your own model.** Compare and Auto agent both accept your own `.onnx` policy, so you can test it with the same physics and fall rules as the shipped one.
- **Crash log.** Every fall is recorded with the exact challenge that caused it, can be replayed, and exported as JSON. The Auto agent writes the same format.
- **Closed training loop.** Falls become a practice set, and an optional Kaggle Worker can retrain the policy on them and hand the result back to Compare. A new policy only ships if it passes the [release gate](/training#release-gate).
- **Pinned toolchain.** MuJoCo 3.11.0 is used everywhere (laptop, training, browser) so training and the browser agree.
