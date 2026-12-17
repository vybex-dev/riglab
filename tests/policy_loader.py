"""Shared policy loader for scoring scripts (.pt checkpoints or exported .onnx models)."""

from __future__ import annotations

from dataclasses import asdict
from pathlib import Path
from typing import Callable

import numpy as np
import torch


class OnnxInferencePolicy:
    """Wraps an exported ONNX actor so it matches mjlab's policy(obs) signature."""

    def __init__(self, onnx_path: Path, device: str | torch.device, clip_actions: float | None = None):
        import onnxruntime as ort

        providers = ["CPUExecutionProvider"]
        if str(device).startswith("cuda") and "CUDAExecutionProvider" in ort.get_available_providers():
            providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]

        self.session = ort.InferenceSession(str(onnx_path), providers=providers)
        inp = self.session.get_inputs()[0]
        self.input_name = inp.name
        self.output_name = self.session.get_outputs()[0].name
        self.fixed_batch_one = len(inp.shape) >= 1 and inp.shape[0] == 1
        self.device = torch.device(device)
        self.clip_actions = clip_actions

    def __call__(self, obs) -> torch.Tensor:
        actor_obs = obs["actor"] if isinstance(obs, dict) or hasattr(obs, "__getitem__") else obs
        arr = actor_obs.detach().cpu().numpy().astype(np.float32, copy=False)
        if self.fixed_batch_one and arr.shape[0] != 1:
            rows = [self.session.run([self.output_name], {self.input_name: arr[i : i + 1]})[0][0] for i in range(arr.shape[0])]
            out = np.stack(rows, axis=0)
        else:
            out = self.session.run([self.output_name], {self.input_name: arr})[0]
        tensor = torch.from_numpy(np.asarray(out, dtype=np.float32)).to(self.device)
        if self.clip_actions is not None:
            tensor = torch.clamp(tensor, -self.clip_actions, self.clip_actions)
        return tensor


def load_scoring_policy(
    model_path: str | Path,
    env,
    agent_cfg,
    task_id: str,
    device: str,
) -> Callable:
    """Load either a .pt checkpoint via MjlabOnPolicyRunner or a .onnx file via onnxruntime."""
    ckpt = Path(model_path)
    assert ckpt.exists(), f"model not found: {ckpt}"

    if ckpt.suffix.lower() == ".onnx":
        return OnnxInferencePolicy(ckpt, device=device, clip_actions=getattr(agent_cfg, "clip_actions", None))

    from mjlab.rl import MjlabOnPolicyRunner
    from mjlab.tasks.registry import load_runner_cls

    runner_cls = load_runner_cls(task_id) or MjlabOnPolicyRunner
    runner = runner_cls(env, asdict(agent_cfg), device=device)
    runner.load(str(ckpt), load_cfg={"actor": True}, strict=True, map_location=device)
    return runner.get_inference_policy(device=device)
