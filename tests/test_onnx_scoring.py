"""Unit tests for OnnxInferencePolicy batching and action parity against onnx_reference.json."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

import numpy as np
import torch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))

from policy_loader import OnnxInferencePolicy  # noqa: E402


class TestOnnxScoring(unittest.TestCase):
    def test_batched_onnx_matches_reference(self) -> None:
        ref_path = ROOT / "web" / "public" / "models" / "onnx_reference.json"
        if not ref_path.exists():
            ref_path = ROOT / "web" / "dist" / "models" / "onnx_reference.json"
        ref = json.loads(ref_path.read_text())
        onnx_path = ROOT / "policies" / ref["onnx"]

        policy = OnnxInferencePolicy(onnx_path, device="cpu", clip_actions=None)
        obs = torch.tensor([c["obs"] for c in ref["cases"]], dtype=torch.float32)
        expected = np.array([c["action"] for c in ref["cases"]], dtype=np.float32)

        actual = policy({"actor": obs}).numpy()
        self.assertEqual(actual.shape, expected.shape)
        np.testing.assert_allclose(actual, expected, atol=1e-5)

        clipped = OnnxInferencePolicy(onnx_path, device="cpu", clip_actions=0.5)({"actor": obs}).numpy()
        self.assertLessEqual(float(np.abs(clipped).max()), 0.5 + 1e-6)


if __name__ == "__main__":
    unittest.main()
