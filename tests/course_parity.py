"""Step C2: verify Python course_world.py matches TypeScript courseGround.ts fixtures.

Run from the repo root:
    uv run python tests/course_parity.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from riglab.course_world import course_heights, course_slabs, course_zones, ground_hash, layout_course

FIXTURES = Path(__file__).resolve().parent / "course_fixtures.json"


def main() -> int:
    doc = json.loads(FIXTURES.read_text())
    fixtures = doc["fixtures"]
    failed = 0

    for fix in fixtures:
        name = fix["name"]
        course = fix["course"]
        layout = layout_course(course)
        raw = course_heights(course, layout)
        slabs = course_slabs(course, layout)
        zones = course_zones(course, layout, raw)
        actual_hash = ground_hash(raw, slabs, zones)

        if layout["nx"] != fix["nx"] or layout["ny"] != fix["ny"]:
            print(f"FAIL {name}: grid ({layout['ny']}, {layout['nx']}) != expected ({fix['ny']}, {fix['nx']})")
            failed += 1
            continue
        if abs(layout["x_end"] - fix["x_end"]) > 1e-6 or abs(layout["goal_x"] - fix["goal_x"]) > 1e-6:
            print(
                f"FAIL {name}: x_end={layout['x_end']} goal_x={layout['goal_x']} "
                f"!= expected x_end={fix['x_end']} goal_x={fix['goal_x']}"
            )
            failed += 1
            continue

        node_mismatch = None
        for s in fix["samples"]:
            ix, iy, exp_h = s["ix"], s["iy"], s["height"]
            act_h = float(raw[iy, ix])
            if abs(act_h - exp_h) > 1e-5:
                node_mismatch = (ix, iy, act_h, exp_h)
                break

        if actual_hash != fix["ground_hash"] or node_mismatch is not None:
            print(f"FAIL {name}: hash={actual_hash} (expected {fix['ground_hash']})")
            if node_mismatch:
                ix, iy, act_h, exp_h = node_mismatch
                print(f"  first differing node (ix={ix}, iy={iy}): got {act_h:.6f}, expected {exp_h:.6f}")
            failed += 1
        else:
            print(f"PASS {name}: hash={actual_hash} nx={layout['nx']} ny={layout['ny']}")

    if failed:
        return 1
    print(f"\nALL {len(fixtures)} FIXTURES MATCHED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
