# riglab versions

Last updated: 2026-12-04

## Rule

MuJoCo 3.11.0 everywhere (Mac, Kaggle, browser). mjlab 1.6.1 requires 3.11.x and refuses 4.x.

## Mac (build and test only)

- Machine: MacBook Air, Apple M2
- Python: 3.12.15 (managed by uv)
- mujoco: 3.11.0
- mjlab: 1.6.1 (pinned in pyproject.toml and uv.lock)
- Node.js: v22.23.4
- three.js: 0.187.0
- Browser MuJoCo (later): @mujoco/mujoco@3.11.0 (installed in web/)

## Kaggle (training)

- GPU: Tesla T4 x2 (mjlab uses the first one), 15 GiB each
- Driver: 580.178.04 (CUDA 13.0); Warp toolkit: CUDA 12.9
- Python: 3.13.16
- mjlab: v1.6.1 (commit 11ffee9816e1d0644e538854bfb8dd8acb82ebba)
- mujoco: 3.11.0, mujoco-warp: 3.11.0, warp-lang: 1.14.0
- torch: 2.9.0, torchvision: 0.24.0, torchrunx: 0.3.4
- rsl-rl-lib: 5.4.2
- uv: 0.13.12

## Training speed (mjlab G1 flat example, 2048 envs, one T4)

- 1.29 to 1.45 s per iteration, about 2,500 to 2,800 iterations per hour
- About 34,000 to 38,000 simulation steps per second
- 100 iterations took 2 min 15 s including first-time GPU compile
- Re-measure with the real riglab robot in Phase 1; it will be slower

## Verified in Phase 0

- Example trains on Kaggle: yes
- Resume from checkpoint: yes (model_99 -> model_149, new session)
- Quota used so far: about 35 min of 30 h/week

## Kaggle session recipe (run first, every session)

    import os
    os.environ["UV_PROJECT_ENVIRONMENT"] = "/tmp/venv"
    os.environ["UV_LINK_MODE"] = "copy"
    !pip install -q uv
    !git clone -q --branch v1.6.1 --depth 1 https://github.com/mujocolab/mjlab.git
    %cd mjlab
    !uv sync

Train: uv run train Mjlab-Velocity-Flat-Unitree-G1 --env.scene.num-envs 2048 --agent.max-iterations 100 --agent.logger tensorboard
Resume: same command plus --agent.resume True
Checkpoints: logs/rsl*rl/g1_velocity/<timestamp>/model*<n>.pt (saved every 50 iterations)

## Known issues and fixes

- uv add mujoco (alone) installs MuJoCo 4.x and breaks mjlab. Use: uv add "mjlab==1.6.1" "mujoco==3.11.0"
- Mac: mujoco viewer failed with "unknown exception" via mjpython -m mujoco.viewer. Workaround: body/view.py with launch_passive, or skip the viewer.
- Kaggle: a .venv saved inside /kaggle/working gets "Permission denied" after a session switch and makes uploads slow (8 GiB). Keep it in /tmp/venv.
  Phase 3 done: rough8 model_8250.pt (500-case, seed 12345)
  mountain 399/500, stairs 482/500, slope 490/500, walk 498/500
  rough9 (resumed from 8250) did not improve: best 385/500. Do not retrain mountain without a new idea.
  Full entry with numbers: docs/failure-ledger.md (add new rejected runs there too).
- Asymmetric Sim-to-Real task (`Riglab-Velocity-Rough-Sim2Real`): drops actor `base_lin_vel`, adds 5-step proprioceptive history + 0–40 ms delay + forward-only height scan (`x >= 0.15 m`) with +-3 cm noise, while keeping privileged critic observations.
