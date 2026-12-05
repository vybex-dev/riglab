"""Phase 4, step 1: export ONE chosen checkpoint to an .onnx file for the browser.

Why this exists: mjlab re-writes <run folder>/<run folder name>.onnx at EVERY checkpoint save,
so the .onnx next to model_8250.pt is the LAST policy of that run, not the 8250 one.
This script loads the exact .pt you name and exports it.

Run on Kaggle, from the riglab folder:
  uv run --no-sync python tests/export_onnx.py <checkpoint.pt> <output.onnx>
Example:
  uv run --no-sync python tests/export_onnx.py \
      logs/rsl_rl/riglab_velocity/2026-12-05_12-41-59_rough8/model_8250.pt \
      policies/riglab_rough_8250.onnx
"""

import sys
from dataclasses import asdict
from pathlib import Path

import numpy as np
import torch

import mjlab.tasks  # noqa: F401  (fills the task list; also finds riglab through the entry point)
from mjlab.envs import ManagerBasedRlEnv
from mjlab.rl import MjlabOnPolicyRunner, RslRlVecEnvWrapper
from mjlab.tasks.registry import load_env_cfg, load_rl_cfg, load_runner_cls
from mjlab.utils.torch import configure_torch_backends

TASK_ID = "Riglab-Velocity-Rough"  # the task the checkpoint was trained on (153 inputs, 12 outputs)


def main():
    ckpt = Path(sys.argv[1])
    out = Path(sys.argv[2])
    assert ckpt.exists(), f"checkpoint not found: {ckpt}"
    configure_torch_backends()
    device = "cuda:0" if torch.cuda.is_available() else "cpu"

    env_cfg = load_env_cfg(TASK_ID, play=True)
    agent_cfg = load_rl_cfg(TASK_ID)
    env_cfg.scene.num_envs = 4
    env_cfg.sim.nconmax = None
    env = ManagerBasedRlEnv(cfg=env_cfg, device=device)
    env = RslRlVecEnvWrapper(env, clip_actions=agent_cfg.clip_actions)
    runner_cls = load_runner_cls(TASK_ID) or MjlabOnPolicyRunner
    runner = runner_cls(env, asdict(agent_cfg), device=device)
    runner.load(str(ckpt), load_cfg={"actor": True}, strict=True, map_location=device)

    out.parent.mkdir(parents=True, exist_ok=True)
    runner.export_policy_to_onnx(str(out.parent), out.name)
    print(f"exported {ckpt.name} -> {out}  ({out.stat().st_size / 1024:.0f} KB)")

    # Check: the .onnx must give the same 12 numbers as the PyTorch policy on real inputs.
    import onnxruntime as ort

    policy = runner.get_inference_policy(device=device)
    obs = env.get_observations()
    with torch.no_grad():
        torch_action = policy(obs).detach().cpu().numpy()
    actor_obs = obs["actor"].detach().cpu().numpy().astype(np.float32)[:1]
    torch_action = torch_action[:1]
    sess = ort.InferenceSession(str(out), providers=["CPUExecutionProvider"])
    onnx_action = sess.run(None, {sess.get_inputs()[0].name: actor_obs})[0]
    diff = float(np.abs(torch_action - onnx_action).max())
    print(f"input {sess.get_inputs()[0].shape}, output {sess.get_outputs()[0].shape}")
    print(f"max difference, PyTorch vs ONNX: {diff:.2e}  ->  {'OK' if diff < 1e-4 else 'MISMATCH'}")


if __name__ == "__main__":
    main()
