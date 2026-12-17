"""Contract tests between body/policy_spec.json, body/print_policy_inputs.py, and web/public/models/onnx_reference.json."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

import mujoco
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "body"))

import ground_samples  # noqa: E402
import print_policy_inputs as pi  # noqa: E402


class TestPolicyContract(unittest.TestCase):
    def test_spec_dimensions_and_joint_order(self) -> None:
        spec = json.loads((ROOT / "body" / "policy_spec.json").read_text())
        self.assertEqual(spec["observation"]["total"], 153)
        self.assertEqual(spec["action"]["size"], 12)
        self.assertEqual(len(spec["ground_samples"]["x_m"]) * len(spec["ground_samples"]["y_m"]), 105)

        model = ground_samples.load_model()
        self.assertEqual(model.nu, 12)
        for i, joint in enumerate(spec["action"]["joints"]):
            joint_id = model.actuator_trnid[i, 0]
            self.assertEqual(model.jnt_qposadr[joint_id], 7 + i)
            name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, joint_id)
            self.assertEqual(name, joint["name"])

    def test_observation_matches_reference_cases(self) -> None:
        ref_path = ROOT / "web" / "public" / "models" / "onnx_reference.json"
        if not ref_path.exists():
            ref_path = ROOT / "web" / "dist" / "models" / "onnx_reference.json"
        ref = json.loads(ref_path.read_text())

        model = ground_samples.load_model()
        data = mujoco.MjData(model)
        pi.reset_to_default_pose(model, data)
        zero_action = np.zeros(pi.N_JOINTS, dtype=np.float32)

        obs_stand = pi.build_observation(model, data, zero_action, [0.0, 0.0, 0.0]).astype(np.float32)
        obs_walk = pi.build_observation(model, data, zero_action, [0.5, 0.0, 0.0]).astype(np.float32)
        by_name = {c["name"]: np.array(c["obs"], dtype=np.float32) for c in ref["cases"]}

        np.testing.assert_allclose(obs_stand, by_name["default pose, standing still"], atol=1e-6)
        np.testing.assert_allclose(obs_walk, by_name["default pose, walk command 0.5 m/s"], atol=1e-6)

    def test_forward_only_grid_drops_behind_torso_samples(self) -> None:
        import torch
        from riglab.ground_grid import RiglabGridPatternCfg

        full_off, _ = RiglabGridPatternCfg(forward_only=False).generate_rays(None, "cpu")
        fwd_off, _ = RiglabGridPatternCfg(forward_only=True).generate_rays(None, "cpu")
        self.assertEqual(tuple(full_off.shape), (105, 3))
        self.assertGreater(fwd_off.shape[0], 0)
        self.assertLess(fwd_off.shape[0], 105)
        self.assertTrue(bool(torch.all(fwd_off[:, 0] >= 0.15)))


if __name__ == "__main__":
    unittest.main()
