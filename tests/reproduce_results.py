"""Reproduce the README headline benchmark table from a checked-in .onnx policy (or .pt checkpoint).

Run from the repo root:
  uv run python tests/reproduce_results.py                       # full 500-case suite on v1 .onnx
  uv run python tests/reproduce_results.py --n 100               # quick 100-case check
  uv run python tests/reproduce_results.py policies/model_8250.pt
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
DEFAULT_MODEL = ROOT / "policies" / "riglab_rough_8250.onnx"

BENCHMARKS = [
    ("walk", "score_policy.py", 0.990, 0.996),
    ("slope", "score_terrain.py", 0.970, 0.980),
    ("stairs", "score_terrain.py", 0.950, 0.964),
    ("mountain", "score_terrain.py", 0.780, 0.798),
]


def main() -> int:
    ap = argparse.ArgumentParser(description="Reproduce RigLab headline scores from .onnx or .pt.")
    ap.add_argument("model", nargs="?", default=str(DEFAULT_MODEL), help="Path to .onnx or .pt policy")
    ap.add_argument("--n", type=int, default=500, help="Cases per test (default 500)")
    args = ap.parse_args()

    model = Path(args.model).resolve()
    if not model.exists():
        print(f"error: model not found: {model}", file=sys.stderr)
        return 2

    rows = []
    all_passed = True
    for test_name, script_name, min_rate, v1_rate in BENCHMARKS:
        cmd = [sys.executable, str(HERE / script_name), str(model), "--test", test_name, "--n", str(args.n)]
        print(f"\n>>> running {' '.join(cmd)}")
        proc = subprocess.run(cmd, cwd=str(ROOT))
        if proc.returncode != 0:
            print(f"error: {script_name} --test {test_name} exited with {proc.returncode}", file=sys.stderr)
            return proc.returncode

        result_path = HERE / "results" / f"{model.parent.name}_{model.stem}_{test_name}_n{args.n}.json"
        data = json.loads(result_path.read_text())
        rate = data["succeeded"] / data["n"]
        passed = rate >= min_rate
        all_passed &= passed
        rows.append((test_name, data["succeeded"], data["n"], rate, min_rate, v1_rate, passed))

    print("\n" + "=" * 72)
    print(f"Model: {model.relative_to(ROOT) if model.is_relative_to(ROOT) else model}  (n={args.n})")
    print(f"{'Test':<10} {'Passed':>10} {'Rate':>8} {'Gate':>8} {'README v1':>10} {'Status':>8}")
    print("-" * 72)
    for name, ok_n, total_n, rate, min_r, v1_r, passed in rows:
        print(
            f"{name:<10} {f'{ok_n} / {total_n}':>10} {rate * 100:7.1f}% "
            f"{min_r * 100:7.1f}% {v1_r * 100:9.1f}% {'PASS' if passed else 'FAIL':>8}"
        )
    print("=" * 72)
    return 0 if all_passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
