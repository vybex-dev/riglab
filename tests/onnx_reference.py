"""Phase 1, step 8d-1: run the policy in Python on a few fixed inputs and save the answers.

The browser will run the SAME inputs through the SAME .onnx file. If its 12 outputs match
the ones saved here, the policy file behaves the same in Python and in the browser.

Run from the repo root:
    uv run python tests/onnx_reference.py
"""

import json
import sys
from pathlib import Path

import mujoco
import numpy as np
import onnxruntime as ort

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "body"))
import ground_samples  # noqa: E402
import print_policy_inputs as pi  # noqa: E402

ONNX_FILE = ROOT / "policies" / "riglab_rough_8250.onnx"
OUT_FILE = ROOT / "web" / "public" / "models" / "onnx_reference.json"

sess = ort.InferenceSession(str(ONNX_FILE), providers=["CPUExecutionProvider"])
in_name = sess.get_inputs()[0].name
print(f"onnxruntime {ort.__version__}, input '{in_name}' {sess.get_inputs()[0].shape}, "
      f"output '{sess.get_outputs()[0].name}' {sess.get_outputs()[0].shape}")


def act(obs: np.ndarray) -> np.ndarray:
    return sess.run(None, {in_name: obs.astype(np.float32)[None, :]})[0][0]


# --- three fixed inputs ---------------------------------------------------------
model = ground_samples.load_model()
data = mujoco.MjData(model)
pi.reset_to_default_pose(model, data)
zero_action = np.zeros(pi.N_JOINTS)

cases = {
    "default pose, standing still": pi.build_observation(model, data, zero_action, [0.0, 0.0, 0.0]),
    "default pose, walk command 0.5 m/s": pi.build_observation(model, data, zero_action, [0.5, 0.0, 0.0]),
    "random numbers (seed 1)": np.random.default_rng(1).normal(0.0, 0.5, 153),
}

out = []
for name, obs in cases.items():
    obs32 = obs.astype(np.float32)  # exactly what the model receives
    action = act(obs32)
    assert obs32.shape == (153,) and action.shape == (12,)
    out.append({"name": name, "obs": obs32.tolist(), "action": action.astype(np.float32).tolist()})
    print(f"\n{name}\n  actions: {np.array2string(action, precision=3, suppress_small=True, max_line_width=110)}")

OUT_FILE.parent.mkdir(parents=True, exist_ok=True)
OUT_FILE.write_text(json.dumps({"onnx": ONNX_FILE.name, "cases": out}))
print(f"\nsaved {len(out)} cases -> {OUT_FILE.relative_to(ROOT)}")