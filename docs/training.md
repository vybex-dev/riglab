# Training, scoring and releasing a policy

## Train a policy

Training was done on Kaggle (2 × Tesla T4). Three tasks are registered through mjlab's entry point:

| Task | Purpose |
|---|---|
| `Riglab-Velocity-Flat` | flat-ground walking |
| `Riglab-Velocity-Flat-Run` | flat walking and running up to 2.0 m/s |
| `Riglab-Velocity-Rough` | slopes, stairs, rough ground and mountain |
| `Riglab-Velocity-Rough-Sim2Real` | asymmetric actor-critic (no actor `base_lin_vel`, 5-step history, 0–40 ms delay, forward-only depth scan) |

```bash
uv run train Riglab-Velocity-Rough --env.scene.num-envs 2048 --agent.logger tensorboard
# resume from the latest checkpoint
uv run train Riglab-Velocity-Rough --env.scene.num-envs 2048 --agent.resume True
```

To focus training on terrain where the browser build failed, point the rough task at a practice set built from the crash log:

```bash
RIGLAB_PRACTICE=training/practice_set.json uv run train Riglab-Velocity-Rough ...
```

See [`VERSIONS.md`](https://github.com/vybex-dev/riglab/blob/main/VERSIONS.md) for the exact Kaggle session recipe and known issues.

## Score and export a policy

Every headline score can be re-measured directly from the checked-in `.onnx` policies (or from a local `.pt` checkpoint):

```bash
# reproduce all four headline scores from the shipped v1 .onnx policy
uv run python tests/reproduce_results.py policies/riglab_rough_8250.onnx --n 500

# or run individual scorers (accepts either .onnx or .pt)
uv run python tests/score_policy.py   policies/riglab_rough_8250.onnx --test walk --n 500
uv run python tests/score_terrain.py  policies/riglab_rough_8250.onnx --test slope --n 500   # or stairs, mountain
uv run --no-sync python tests/export_onnx.py <checkpoint.pt> policies/<name>.onnx
```

`tests/fixed_tests.json` and `tests/terrain_tests.json` are frozen on purpose. **Never edit or regenerate them**, or scores stop being comparable.

Checkpoints (`*.pt`) are not stored in the repo; the exported `.onnx` policies are, and all scorers run both formats.

## Release gate

A new policy is added to `policies/policies.json` only if, on the frozen 500-case tests, it scores at least:

| Test | Minimum | v1 |
|---|---:|---:|
| Walk | 99.0 % | 99.6 % |
| Slope | 97.0 % | 98.0 % |
| Stairs | 95.0 % | 96.4 % |
| Mountain | 78.0 % | 79.8 % |

**and** passes more of the saved failed courses than v1 does (`tests/score_courses.py`).

`policies/policies.json` is the version list the website reads. It currently holds v1 (the default) and five earlier checkpoints kept for comparison.

## Cloud training (optional)

After an Auto agent run, the **Train from these crashes** card can train the v1 policy further on the falls it found, on a free Kaggle GPU, and open the result in Compare as robot B. A second Cloudflare Worker, [`worker-train/`](https://github.com/vybex-dev/riglab/blob/main/worker-train/README.md), holds the Kaggle credentials and a password; the website only knows its address (`VITE_TRAIN_URL`, same pattern as the AI relay). The Worker pushes a private Kaggle kernel that builds the practice set, resumes `model_8250.pt` from a private `riglab-ckpt` dataset, trains, exports the `.onnx` and hands it back. Nothing changes if the Worker is not set up: the card just shows a plain error. Setup (Kaggle dataset, secrets, deploy, curl tests) is in [`worker-train/README.md`](https://github.com/vybex-dev/riglab/blob/main/worker-train/README.md).
