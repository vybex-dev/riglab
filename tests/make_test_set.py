"""Phase 2, step 5a: build the FIXED test set (saved seeds).

Run once:   uv run python tests/make_test_set.py
It writes tests/fixed_tests.json. COMMIT that file and never regenerate it later,
because old and new policies must face exactly the same cases.

Each test is a list of cases. A case is one robot run, fully described by numbers:
what speed we ask for, when we shove it, and how long we watch it.
Same seed -> same case, on your Mac, on Kaggle, anywhere.
"""

import hashlib
import json
from pathlib import Path

import numpy as np

OUT = Path(__file__).resolve().parent / "fixed_tests.json"

N_CASES = 500   # saved per test. Quick checks use the first 100, the final
                # improvement round (Phase 6) uses all 500.
QUICK = 100

# One base number per test, so the three tests never share seeds.
# Do not change these once you have started scoring policies.
BASE_SEED = {"stand": 1000, "walk": 2000, "run": 3000}


def make_shoves(rng, count_range, speed_range, first_after_s, duration_s):
    """Random pushes. A shove is a sudden sideways speed kick, in metres/second."""
    count = int(rng.integers(count_range[0], count_range[1] + 1))
    shoves = []
    for _ in range(count):
        angle = rng.uniform(0, 2 * np.pi)          # which direction
        size = rng.uniform(*speed_range)           # how hard
        shoves.append({
            "time_s": round(float(rng.uniform(first_after_s, duration_s - 1.0)), 2),
            "vx": round(float(size * np.cos(angle)), 3),
            "vy": round(float(size * np.sin(angle)), 3),
        })
    return sorted(shoves, key=lambda s: s["time_s"])


def make_case(test, i):
    seed = BASE_SEED[test] + i
    rng = np.random.default_rng(seed)

    if test == "stand":
        # Stand still, small shoves, stay up for 10 s.
        duration = 10.0
        cmd = {"vx": 0.0, "vy": 0.0, "yaw": 0.0}
        shoves = make_shoves(rng, (0, 2), (0.05, 0.25), 1.0, duration)
        needs = "stays up for the whole 10 s"

    elif test == "walk":
        # Flat ground, 0 to 1.0 m/s forward, with turning. Pass: no fall.
        duration = 20.0
        cmd = {"vx": round(float(rng.uniform(0.0, 1.0)), 2),
               "vy": 0.0,
               "yaw": round(float(rng.uniform(-0.5, 0.5)), 2)}
        shoves = make_shoves(rng, (0, 2), (0.05, 0.25), 2.0, duration)
        needs = "no fall in 20 s"

    elif test == "run":
        # Flat ground, 1.0 to 2.0 m/s. Added later, once walking passes.
        duration = 20.0
        cmd = {"vx": round(float(rng.uniform(1.0, 2.0)), 2),
               "vy": 0.0,
               "yaw": round(float(rng.uniform(-0.3, 0.3)), 2)}
        shoves = make_shoves(rng, (0, 1), (0.05, 0.20), 2.0, duration)
        needs = "no fall in 20 s"

    return {"id": f"{test}-{i:03d}", "seed": seed, "duration_s": duration,
            "command": cmd, "shoves": shoves, "pass_rule": needs}


def main():
    tests = {}
    for test in ("stand", "walk", "run"):
        tests[test] = [make_case(test, i) for i in range(N_CASES)]

    # A fingerprint, so you can check later that nobody changed the file.
    digest = hashlib.sha256(json.dumps(tests, sort_keys=True).encode()).hexdigest()[:16]

    doc = {
        "about": "riglab fixed tests. Never edit. Never regenerate.",
        "quick_n": QUICK,
        "pass_rules": {
            "stand": "all quick cases stay up 10 s",
            "walk": "no fall in 95 of 100",
            "run": "no fall in 90 of 100",
        },
        "fingerprint": digest,
        "tests": tests,
    }
    OUT.write_text(json.dumps(doc, indent=1))

    print(f"wrote {OUT}  fingerprint {digest}")
    for name, cases in tests.items():
        v = [c["command"]["vx"] for c in cases]
        s = sum(len(c["shoves"]) for c in cases)
        print(f"  {name:5s} {len(cases)} cases, vx {min(v):.2f}..{max(v):.2f}, {s} shoves total")


if __name__ == "__main__":
    main()
