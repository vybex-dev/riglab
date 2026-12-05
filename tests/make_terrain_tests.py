"""Phase 3, step 4: build the FIXED terrain test set (saved seeds) -> tests/terrain_tests.json.

Run once:   uv run python tests/make_terrain_tests.py
Leaves tests/fixed_tests.json completely untouched. Never regenerate after scoring begins.

Defines three tests matching Phase 3 targets:
  - slope    : up and down, 5 to 15 degrees            (passes when >= 90 of 100)
  - stairs   : up and down, 3 to 8 cm rise, 35 cm tread (passes when >= 90 of 100)
  - mountain : 1.20 m climb, 12-15 deg, 2-4 cm rough, 20 s limit (passes when >= 80 of 100)
"""

import hashlib
import json
import math
from pathlib import Path

import numpy as np

import mjlab.tasks  # noqa: F401
from riglab.terrains import (
    MOUNTAIN_HEIGHT_M,
    MOUNTAIN_PATCH_SIZE,
    MOUNTAIN_ROUGHNESS_M_RANGE,
    MOUNTAIN_SPAWN_X_M,
    MOUNTAIN_START_PAD_M,
    MOUNTAIN_STEEPNESS_DEG_RANGE,
    MOUNTAIN_TIME_LIMIT_S,
)

OUT = Path(__file__).resolve().parent / "terrain_tests.json"

N_CASES = 500
QUICK = 100
BASE_SEED = {"slope": 4000, "stairs": 5000, "mountain": 6000}


def make_shoves(rng, count_range, speed_range, first_after_s, duration_s):
    count = int(rng.integers(count_range[0], count_range[1] + 1))
    shoves = []
    for _ in range(count):
        angle = rng.uniform(0, 2 * np.pi)
        size = rng.uniform(*speed_range)
        shoves.append({
            "time_s": round(float(rng.uniform(first_after_s, duration_s - 1.0)), 2),
            "vx": round(float(size * np.cos(angle)), 3),
            "vy": round(float(size * np.sin(angle)), 3),
        })
    return sorted(shoves, key=lambda s: s["time_s"])


def make_case(test: str, i: int) -> dict:
    seed = BASE_SEED[test] + i
    rng = np.random.default_rng(seed)

    if test == "slope":
        direction = "up" if i % 2 == 0 else "down"
        slope_deg = round(float(rng.uniform(5.0, 15.0)), 2)
        duration = 20.0
        cmd = {
            "vx": round(float(rng.uniform(0.45, 0.80)), 2),
            "vy": 0.0,
            "yaw": round(float(rng.uniform(-0.15, 0.15)), 2),
        }
        shoves = make_shoves(rng, (0, 1), (0.05, 0.15), 3.0, duration)
        return {
            "id": f"slope-{i:03d}",
            "seed": seed,
            "duration_s": duration,
            "direction": direction,
            "slope_deg": slope_deg,
            "command": cmd,
            "shoves": shoves,
            "min_dist_xy_m": 2.5,
        }

    if test == "stairs":
        direction = "up" if i % 2 == 0 else "down"
        step_height_m = round(float(rng.uniform(0.03, 0.08)), 4)
        duration = 20.0
        cmd = {
            "vx": round(float(rng.uniform(0.40, 0.70)), 2),
            "vy": 0.0,
            "yaw": 0.0,
        }
        shoves = make_shoves(rng, (0, 1), (0.05, 0.15), 3.0, duration)
        return {
            "id": f"stairs-{i:03d}",
            "seed": seed,
            "duration_s": duration,
            "direction": direction,
            "step_height_m": step_height_m,
            "step_width_m": 0.35,
            "command": cmd,
            "shoves": shoves,
            "min_dist_xy_m": 2.5,
        }

    if test == "mountain":
        steepness_deg = round(float(rng.uniform(*MOUNTAIN_STEEPNESS_DEG_RANGE)), 2)
        roughness_m = round(float(rng.uniform(*MOUNTAIN_ROUGHNESS_M_RANGE)), 4)
        slope = math.tan(math.radians(steepness_deg))
        max_run = MOUNTAIN_PATCH_SIZE[0] - MOUNTAIN_START_PAD_M - 1.5
        run_m = min(max_run, MOUNTAIN_HEIGHT_M / slope)
        actual_height_m = round(run_m * slope, 3)
        summit_dx_m = round(MOUNTAIN_START_PAD_M + run_m - MOUNTAIN_SPAWN_X_M, 2)
        cmd = {
            "vx": round(float(rng.uniform(0.55, 0.80)), 2),
            "vy": 0.0,
            "yaw": 0.0,
        }
        return {
            "id": f"mountain-{i:03d}",
            "seed": seed,
            "duration_s": MOUNTAIN_TIME_LIMIT_S,
            "height_m": actual_height_m,
            "steepness_deg": steepness_deg,
            "roughness_m": roughness_m,
            "summit_dx_m": summit_dx_m,
            "summit_dz_m": round(actual_height_m - 0.15, 3),
            "command": cmd,
            "shoves": [],
        }

    raise ValueError(f"Unknown test: {test}")


def main():
    tests = {name: [make_case(name, i) for i in range(N_CASES)] for name in ("slope", "stairs", "mountain")}
    digest = hashlib.sha256(json.dumps(tests, sort_keys=True).encode()).hexdigest()[:16]

    doc = {
        "about": "riglab Phase 3 fixed terrain tests. Never edit. Never regenerate.",
        "quick_n": QUICK,
        "mountain_spec": {
            "height_m": MOUNTAIN_HEIGHT_M,
            "steepness_deg_range": list(MOUNTAIN_STEEPNESS_DEG_RANGE),
            "roughness_m_range": list(MOUNTAIN_ROUGHNESS_M_RANGE),
            "time_limit_s": MOUNTAIN_TIME_LIMIT_S,
            "patch_size_m": list(MOUNTAIN_PATCH_SIZE),
            "start_pad_m": MOUNTAIN_START_PAD_M,
            "pass_rule": "no fall and reaches summit plateau (dz >= height_m - 0.15 and dx >= summit_dx_m) within 20.0 s",
        },
        "pass_rules": {
            "slope": "no fall, moves >= 2.5 m, >= 50% asked speed in 90 of 100",
            "stairs": "no fall, moves >= 2.5 m, >= 50% asked speed in 90 of 100",
            "mountain": "no fall and reaches summit within 20 s in 80 of 100",
        },
        "fingerprint": digest,
        "tests": tests,
    }
    OUT.write_text(json.dumps(doc, indent=1))
    print(f"wrote {OUT}  fingerprint {digest}")
    for name, cases in tests.items():
        print(f"  {name:8s} {len(cases)} cases")


if __name__ == "__main__":
    main()
