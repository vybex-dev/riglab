# Modes

The site has three tools (plus a landing page with a 3D showcase). They share the same physics, challenge format and fall rules, so a result from one can be reproduced in another.

| Mode | Page | What it is for |
|---|---|---|
| **Simulator** | [`challenge.html`](https://vybex-dev.github.io/riglab/challenge.html) | Three tabs: a **single challenge** (by hand, from a sentence or from a photo), a **custom course** you chain together, and **room safety** (furniture and walking people). Watch the robot, shove it, replay falls. |
| **Compare** | [`compare.html`](https://vybex-dev.github.io/riglab/compare.html) | Run two policies side by side on the same ground, speed and shoves, and see which one lasts. |
| **Auto agent** | [`agent.html`](https://vybex-dev.github.io/riglab/agent.html) | Upload a policy and let an agent run it on every ground, grip, speed and shove, then export one JSON file to train from. |

## Simulator

The Simulator page has three setup tabs. All of them use the same physics, the same policy and the same fall detector.

- **Single challenge.** One ground type, set by hand, by sentence or by photo (see [Challenge format](/challenge-format)).
- **Custom course.** See [Custom courses](/custom-courses).
- **Room safety.** See [Room safety](/room-safety).

## Compare

Two robots, two MuJoCo worlds, one set of conditions. Each lane runs its own policy, and both take the same 20 ms decision at the same simulated time, so a shove, a speed change or a ground change always reaches both together.

- **Pick or upload a model for each lane.** Choose a bundled version, or press **Load .onnx** to run your own policy as robot A or B. Swap the two with one click.
- **Same scenario for both.** Use a ready-made scenario, describe one in a sentence or photo, or edit any field by hand (stairs, slope, mountain, rough ground, grip, seed). The scenario can also be pasted in as JSON.
- **Same disturbance for both.** Set the shove strength (40–240 N) and shove manually, or turn on automatic shoves every 3 s or 5 s.
- **Live head-to-head.** Each lane shows its state, distance, speed, uprightness and height. A race track and two charts (distance over time, uprightness over time) show who is ahead and when a robot starts to lose balance. A headline states the winner and why.
- **Benchmark.** **Run all scenarios** puts both models through every ready-made scenario at 8× real time and scores each one in a results sheet you can copy or download as JSON.
- **Camera.** Five views (angle, side, chase, front, top), linked or independent orbit, and zoom.
- **Keys.** `Space` run, `R` reset, `S` shove, `1`–`5` view, `L` link cameras, `+` / `−` zoom.

## Auto agent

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
