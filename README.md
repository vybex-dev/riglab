<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="web/public/logo-white.svg">
  <source media="(prefers-color-scheme: light)" srcset="web/public/logo.svg">
  <img src="web/public/logo.svg" alt="riglab" height="64">
</picture>

**Describe the ground. Watch a humanoid try to walk it.**

A 1.2 m simulated humanoid, trained with reinforcement learning to walk over stairs, slopes, rough ground and a rocky mountain, and running **entirely in your browser**. Type a sentence or upload a photo of real terrain, and an AI turns it into a challenge the robot has to survive. Then put two policies head to head, or let an agent stress-test your own model on every ground.

[![Publish site](https://github.com/vybex-dev/riglab/actions/workflows/pages.yml/badge.svg)](https://github.com/vybex-dev/riglab/actions/workflows/pages.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
![Python](https://img.shields.io/badge/python-3.12-3776AB?logo=python&logoColor=white)
![MuJoCo](https://img.shields.io/badge/MuJoCo-3.11.0-orange)
![mjlab](https://img.shields.io/badge/mjlab-1.6.1-black)
![TypeScript](https://img.shields.io/badge/TypeScript-Vite-3178C6?logo=typescript&logoColor=white)
![ONNX Runtime](https://img.shields.io/badge/ONNX%20Runtime-Web-005CED?logo=onnx&logoColor=white)

[**Live demo**](https://vybex-dev.github.io/riglab/challenge.html) · [Modes](#modes) · [How it works](#how-it-works) · [Results](#results) · [Quick start](#quick-start) · [Architecture](#architecture)

</div>

---

## Highlights

- **Runs fully client-side.** The physics engine (MuJoCo, compiled to WebAssembly) and the neural-network policy (ONNX Runtime Web) both run in the browser. No GPU server, no install.
- **Trained for hard terrain.** Slopes up to 15°, stairs from 3 to 8 cm, rough rocky ground, and a 1.2 m rocky mountain climb, all learned with PPO in [mjlab](https://github.com/mujocolab/mjlab).
- **Terrain from a sentence or a photo.** An AI reads your description, and plain, auditable code scales it to the robot's size and clamps it to what the robot was trained on. You see every adjustment before the run starts.
- **Honest, reproducible evaluation.** Fixed test sets, a fixed seed and written pass rules. Every number in this README can be re-measured.
- **Three modes.** A hands-on **Simulator**, a side-by-side **Compare** mode for two policies, and an **Auto agent** that tests a model on every ground and exports one JSON file. See [Modes](#modes).
- **Bring your own model.** Compare and Auto agent both accept your own `.onnx` policy, so you can test it with the same physics and fall rules as the shipped one.
- **Crash log.** Every fall is recorded with the exact challenge that caused it, can be replayed, and exported as JSON. The Auto agent writes the same format.
- **Pinned toolchain.** MuJoCo 3.11.0 is used everywhere (laptop, training, browser) so training and the browser agree.

## Modes

The site has three tools. They share the same physics, challenge format and fall rules, so a result from one can be reproduced in another.

| Mode | Page | What it is for |
|---|---|---|
| **Simulator** | [`challenge.html`](https://vybex-dev.github.io/riglab/challenge.html) | Build one challenge by hand, from a sentence or from a photo. Watch the robot walk it, shove it, replay falls. |
| **Compare** | [`compare.html`](https://vybex-dev.github.io/riglab/compare.html) | Run two policies side by side on the same ground, speed and shoves, and see which one lasts. |
| **Auto agent** | [`agent.html`](https://vybex-dev.github.io/riglab/agent.html) | Upload a policy and let an agent run it on every ground, grip, speed and shove, then export one JSON file to train from. |

### Compare

Two robots, two MuJoCo worlds, one set of conditions. Each lane runs its own policy, and both take the same 20 ms decision at the same simulated time, so a shove, a speed change or a ground change always reaches both together.

- **Pick or upload a model for each lane.** Choose a bundled version, or press **Load .onnx** to run your own policy as robot A or B. Swap the two with one click.
- **Same scenario for both.** Use a ready-made scenario, describe one in a sentence or photo, or edit any field by hand (stairs, slope, mountain, rough ground, grip, seed). The scenario can also be pasted in as JSON.
- **Same disturbance for both.** Set the shove strength (40–240 N) and shove manually, or turn on automatic shoves every 3 s or 5 s.
- **Live head-to-head.** Each lane shows its state, distance, speed, uprightness and height. A race track and two charts (distance over time, uprightness over time) show who is ahead and when a robot starts to lose balance. A headline states the winner and why.
- **Benchmark.** **Run all scenarios** puts both models through every ready-made scenario at 8× real time and scores each one in a results sheet you can copy or download as JSON.
- **Camera.** Five views (angle, side, chase, front, top), linked or independent orbit, and zoom.
- **Keys.** `Space` run, `R` reset, `S` shove, `1`–`5` view, `L` link cameras, `+` / `−` zoom.

### Auto agent

The Simulator makes you drag a slider, press run, look, and repeat. The agent does that for you. Its test plan is built from the same rules the Simulator uses (`challenge.ts`), so if a ground type is added or a limit is widened, the plan follows.

1. **Load a model.** Upload a `.onnx` file (or drop it on the 3D view), or pick a bundled one. It is checked for the right input and output size and for NaN output.
2. **Choose how thorough.**

   | Level | Runs | Approx. time | What it covers |
   |---|---:|---:|---|
   | Quick | ~30 | ~40 s | the corners of every ground (a smoke test) |
   | Standard | ~250 | ~4 min | a grid of every ground and parameter, plus shoves and speed changes |
   | Full | ~670 | ~12 min | a dense grid, more seeds, more shoves |

   You can switch individual categories on or off: flat, stairs, slopes, rough ground, mountain, shoves, speed changes.
3. **Boundary search.** After the grid, the agent bisects one difficulty slider at a time to find the hardest value your model still passes.
4. **Watch or go fast.** A live 3D preview runs at up to 6× real time; turn it off for full speed. Live results and a separate error log fill in as runs finish. A recovery banner offers a partial log if the page is closed mid-run.
5. **Export JSON.** One file holds everything:

   | Key | Content |
   |---|---|
   | `model` | name, size, sha256, input and output sizes |
   | `run` | how the agent was set up and how long it took |
   | `summary` | pass, fall, timeout and error counts, per ground family and per fall reason |
   | `limits_found` | the hardest value of each slider the model still passed |
   | `training_hints` | failing cases in the `practice_set.json` shape, failing parameter ranges and a suggested ground mix |
   | `checks` | model contract, odd-input and same-input-same-output checks |
   | `results` | one line per run, with distance, tilt, height and more |
   | `crashes` | every fall as a crash record, the same format as the Simulator export |
   | `error_logs` | software errors (a run that threw, NaN physics, a model that returned garbage) |

   Falls and software errors are kept apart: a model that falls is a result, a model that crashes the software is a bug report.

**Closing the loop.** Import the agent's JSON on the Simulator page to replay any fall, or turn it into a practice set for training:

```bash
uv run python tests/build_practice_set.py <agent-export.json>
RIGLAB_PRACTICE=training/practice_set.json uv run train Riglab-Velocity-Rough ...
```

## How it works

```
 "six steep stairs        ┌─────────────┐   JSON    ┌───────────────┐   ┌──────────────┐
  going up, wet"   ─────► │  Cloudflare │ ───────►  │ scale + clamp │──►│ terrain built│
  or a photo              │  Worker     │  fixed    │ (plain code)  │   │ in MuJoCo    │
                          │  (Gemini)   │  fields   └───────────────┘   └──────┬───────┘
                          └─────────────┘                                      │
                                                                               ▼
                    ┌─────────────┐   12 joint targets   ┌───────────────────────────┐
                    │ ONNX policy │ ◄─── 153 inputs ───  │ MuJoCo (WASM) @ 50 Hz     │
                    │ (browser)   │ ───────────────────► │ + three.js rendering      │
                    └─────────────┘                      └─────────────┬─────────────┘
                                                                       ▼
                                                        finished ✔  or  fell ✘ → crash log
```

1. **Describe** the ground in a sentence or upload a photo (or pick a preset).
2. **Interpret.** A small Cloudflare Worker asks Gemini to fill a fixed schema (ground type, stair height, slope angle, grip, and so on). Anything the input does not say stays empty; the AI never invents numbers.
3. **Adapt.** The browser converts real-world sizes to the robot's scale (a 17 cm house step becomes about 7.5 cm) and clamps everything to the ranges the policy was trained on. Every change is shown to you.
4. **Run.** The same MuJoCo physics used in training steps the robot at 200 Hz while the policy decides at 50 Hz.
5. **Learn from failure.** Falls are detected, logged with their challenge, and can be replayed or exported.

## The robot

The physics body is **generated from measurements** of a visual model (`RobotExpressive.glb`), scaled to 1.2 m. It is made of boxes and capsules with six joints per leg, and uses the same joint names and ordering as the Unitree G1 in mjlab so existing joint-matching settings carry over.

<div align="center">
  <img src="body/riglab_check.png" alt="riglab physics body, front and side view" width="720">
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

The full contract between the simulator and the browser lives in [`body/policy_spec.json`](body/policy_spec.json). Change it and you change the policy's inputs, so treat it as frozen.

## Results

The shipped policy (**v1, `riglab_rough_8250`**) was scored on fixed 500-case test sets with a fixed seed (`12345`) that fixes body mass, grip, motor strength and start pose.

| Test | Passed | Rate | Pass rule |
|---|---:|---:|---|
| Walk (flat) | 498 / 500 | 99.6 % | no fall |
| Slope (up to 15°) | 490 / 500 | 98.0 % | no fall, moves ≥ 2.5 m, reaches ≥ 50 % of the asked speed |
| Stairs (3–8 cm) | 482 / 500 | 96.4 % | no fall, moves ≥ 2.5 m, reaches ≥ 50 % of the asked speed |
| Mountain (1.2 m, 12–15°) | 399 / 500 | 79.8 % | no fall and reaches the summit plateau within 20 s |

Training randomises body mass (about 0.8–1.2×), motor strength (0.8–1.2×), foot friction and centre of mass, and applies random shoves.

**What did not work.** A continued run (`rough9`, resumed from 8250) did not improve the mountain score (best 385 / 500). The mountain is the known weak spot, and it is documented as such rather than hidden. See [`VERSIONS.md`](VERSIONS.md).

## Quick start

### Use the web app

Open the **[live demo](https://vybex-dev.github.io/riglab/challenge.html)**, pick a preset or describe some terrain, and press run.

To go further, open **[Compare](https://vybex-dev.github.io/riglab/compare.html)** to race two policies on the same ground, or **[Auto agent](https://vybex-dev.github.io/riglab/agent.html)** to test your own `.onnx` model on every ground.

### Run the web app locally

Requires Node.js 22+.

```bash
cd web
npm ci
npm run dev        # http://localhost:5173
```

`npm run dev` and `npm run build` first sync the body, the policies and the ONNX Runtime WASM files into `public/`. To use your own AI relay instead of the default, set `VITE_AI_URL` when you build.

```bash
# production build for GitHub Pages (served from /<repo name>/)
VITE_BASE=/riglab/ npm run build
```

### Set up the Python side (body, training, scoring)

Requires Python 3.12 and [uv](https://docs.astral.sh/uv/).

```bash
git clone https://github.com/vybex-dev/riglab.git
cd riglab
uv sync

# regenerate the physics body from measurements
uv run python body/measure_model.py     # only if the visual model changed
uv run python body/generate_body.py     # writes body/riglab.xml

# check that mjlab builds the task with 153 inputs and 12 outputs
uv run python training/check_task.py
```

> **Pin matters.** `uv add mujoco` on its own installs MuJoCo 4.x and breaks mjlab. Use `uv add "mjlab==1.6.1" "mujoco==3.11.0"`.

### Train a policy

Training was done on Kaggle (2 × Tesla T4). Three tasks are registered through mjlab's entry point:

| Task | Purpose |
|---|---|
| `Riglab-Velocity-Flat` | flat-ground walking |
| `Riglab-Velocity-Flat-Run` | flat walking and running up to 2.0 m/s |
| `Riglab-Velocity-Rough` | slopes, stairs, rough ground and mountain |

```bash
uv run train Riglab-Velocity-Rough --env.scene.num-envs 2048 --agent.logger tensorboard
# resume from the latest checkpoint
uv run train Riglab-Velocity-Rough --env.scene.num-envs 2048 --agent.resume True
```

To focus training on terrain where the browser build failed, point the rough task at a practice set built from the crash log:

```bash
RIGLAB_PRACTICE=training/practice_set.json uv run train Riglab-Velocity-Rough ...
```

See [`VERSIONS.md`](VERSIONS.md) for the exact Kaggle session recipe and known issues.

### Score and export a checkpoint

```bash
uv run python tests/score_policy.py   <checkpoint.pt> --test walk --n 500
uv run python tests/score_terrain.py  <checkpoint.pt> --test slope      # or stairs, mountain
uv run --no-sync python tests/export_onnx.py <checkpoint.pt> policies/<name>.onnx
```

`tests/fixed_tests.json` and `tests/terrain_tests.json` are frozen on purpose. **Never edit or regenerate them**, or scores stop being comparable.

Checkpoints (`*.pt`) are not stored in the repo. The exported `.onnx` policies are.

### Cloud training (optional)

After an Auto agent run, the **Train from these crashes** card can train the v1 policy further on the falls it found, on a free Kaggle GPU, and open the result in Compare as robot B. A second Cloudflare Worker, [`worker-train/`](worker-train/README.md), holds the Kaggle credentials and a password; the website only knows its address (`VITE_TRAIN_URL`, same pattern as the AI relay). The Worker pushes a private Kaggle kernel that builds the practice set, resumes `model_8250.pt` from a private `riglab-ckpt` dataset, trains, exports the `.onnx` and hands it back. Nothing changes if the Worker is not set up: the card just shows a plain error. Setup (Kaggle dataset, secrets, deploy, curl tests) is in [`worker-train/README.md`](worker-train/README.md).

### Deploy the AI relay (optional)

The website never sees the Gemini key. A small Cloudflare Worker holds it. Setup takes about five minutes; follow [`worker/README.md`](worker/README.md).

| Protection | Detail |
|---|---|
| Secret key | stored as a Cloudflare secret, never in the repo or browser |
| Origin allow-list | other websites are refused (this alone does not stop a scripted client faking the header) |
| Rate limit | 8 requests per minute per visitor, per Cloudflare location (approximate) |
| Size limits | 500 characters of text, about 1 MB of image, JPEG / PNG / WebP only |
| One fixed job | the instruction lives in the Worker, so the relay cannot be used as a general Gemini proxy |
| Constrained output | fixed schema; unknown fields are dropped and strings are sanitised |
| Privacy | photos are shrunk to 768 px and re-encoded in the browser, which strips camera, date and GPS metadata before upload |

Set a spend or quota cap on the Gemini key's project as the final safety net.

## Challenge format

A challenge is one small JSON object. The same object builds the ground, is stored in the crash log, and is what the AI fills in. The `seed` makes the same challenge always build the same ground.

```json
{
  "ground": "stairs",
  "direction": "up",
  "rise_cm": 5,
  "tread_cm": 35,
  "steps": 6,
  "slope_deg": 8,
  "rough_cm": 2,
  "grip": 1.0,
  "speed_mps": 0.5,
  "seed": 1,
  "note": "six stairs going up"
}
```

Values outside the trained range are clamped to the nearest edge:

| Field | Range |
|---|---|
| `rise_cm` | 3 – 8 |
| `tread_cm` | 30 – 50 (the foot is 26 cm long) |
| `steps` | 1 – 12 |
| `slope_deg` | 0 – 15 (mountain: 5 – 15) |
| `rough_cm` | 0 – 5 |
| `grip` | 0.3 – 1.2 |
| `speed_mps` | 0 – 1.0 |

## Architecture

```
riglab/
├── body/               Robot body: measurements → generated MuJoCo XML, policy_spec.json, plots, viewers
├── src/riglab/         mjlab package: robot config, tasks, terrains, ground-scan grid, practice sets
├── training/           Task checks and the practice set used to focus training
├── tests/              Fixed test sets, scorers, ONNX export and reference checks
├── policies/           Exported ONNX policies and policies.json (the version list)
├── crashes/            Exported crash logs from the browser
├── web/                Vite + TypeScript site: MuJoCo WASM, ONNX Runtime Web, three.js
│   └── src/            challenge, terrain, policy runner, fall detector, crash log, AI client,
│                       compare (compare, compareCharts, compareStage), auto agent (agentPlan, agent_run, agentReport)
├── worker/             Cloudflare Worker that relays requests to Gemini
├── worker-train/       Cloudflare Worker that starts a Kaggle training run from the Auto agent page
├── .github/workflows/  Builds and publishes the site to GitHub Pages
└── VERSIONS.md         Pinned versions, training recipe, known issues
```

### Tech stack

| Layer | Tools |
|---|---|
| Physics | MuJoCo 3.11.0 (Python and WebAssembly), MuJoCo Warp for GPU training |
| Training | mjlab 1.6.1, rsl-rl (PPO), PyTorch |
| Inference | ONNX Runtime Web 1.31.1 |
| Rendering | three.js |
| Web | Vite, TypeScript |
| AI relay | Cloudflare Workers, Google Gemini |
| Hosting | GitHub Pages via GitHub Actions |

## Known limitations

- The policy is trained for **forward walking up to 1.0 m/s** on the ranges above. It is not expected to handle terrain outside them, and the app clamps requests accordingly.
- The mountain climb succeeds in roughly four of five cases, not nine of ten.
- The AI estimates sizes from text and photos; photos in particular give rough numbers. The app shows what it changed so you can judge.
- The arms carry weight but do not collide with anything, and there is no self-collision.
- This is a simulation of a simulated robot. Nothing here has been run on hardware.

## Contributing

Issues and pull requests are welcome. For anything larger than a small fix, please open an issue first so we can agree on the approach. When changing the robot body, edit `body/generate_body.py` and regenerate, never `body/riglab.xml` by hand, and keep the frozen test files untouched.

## License

Copyright 2026 Harsh. Licensed under the [Apache License, Version 2.0](LICENSE). See [`NOTICE`](NOTICE) for attribution and third-party material.

## Acknowledgements

- [MuJoCo](https://github.com/google-deepmind/mujoco) and [MuJoCo Warp](https://github.com/google-deepmind/mujoco_warp) for the physics.
- [mjlab](https://github.com/mujocolab/mjlab) for the training framework and the Unitree G1 task this one builds on.
- [RobotExpressive](https://threejs.org/examples/#webgl_animation_skinning_morph) by Tomás Laulhé (modified by Don McCurdy), the visual model the body was measured from.
- [three.js](https://threejs.org/) and [ONNX Runtime Web](https://onnxruntime.ai/) for rendering and in-browser inference.

## Custom courses

The Challenge page (`web/challenge.html`) includes a **Custom course** builder for chaining pieces (`flat`, `stairs`, `slope`, `mountain`, `rough`) with full-width wet-floor patches (lower friction).

- **Course geometry parity**: `uv run python tests/course_parity.py` verifies that `src/riglab/course_world.py` matches `web/src/courseGround.ts` (`tests/course_fixtures.json`).
- **Practice set from v2 crash exports**: `uv run python tests/build_practice_set.py <export.json>` extracts `<= 5.4 m` training snippets around `needs_practice` and `cant_see` failures (pass `--include-stretch` for `stretch`; `beyond_robot` is never included).
- **Check proportions**: `uv run python training/check_practice.py training/practice_set.json` verifies sub-terrain shares sum to `1.0`.
- **Re-run in browser & Python**: Use **Re-run all course crashes** on `challenge.html` or run `uv run python tests/score_courses.py <checkpoint.pt> <export.json>` to check how many previously failed courses now pass.

### Release gate

A new policy is added to `policies/policies.json` only if, on the frozen 500-case tests, it scores at least:

- **walk**: 99.0% (v1: 99.6%)
- **slope**: 97.0% (v1: 98.0%)
- **stairs**: 95.0% (v1: 96.4%)
- **mountain**: 78.0% (v1: 79.8%)

**and** passes more of the saved failed courses than v1 does.

