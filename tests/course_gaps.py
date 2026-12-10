"""Regression test: a custom course must have no gap, pit or ramp next to a staircase.

The height-field only has a sample every 0.3 m and MuJoCo joins samples with straight lines, so a
staircase that starts (down) or ends (up) at a different height than its neighbour used to leave a
steep ramp / pit beside it. courseSlabs() now adds "ledge" boxes that bury that ramp. This test
rebuilds the surface the physics engine sees (height-field joined linearly, then the highest box on
top) along the lane centre and compares it with the ground the course is supposed to have.

Pure numpy, no MuJoCo needed. Run from the repo root:
    PYTHONPATH=src python tests/course_gaps.py          (or: uv run python tests/course_gaps.py)
"""

from __future__ import annotations

import sys

import numpy as np

from riglab.course_world import CELL, X_START, course_heights, course_slabs, layout_course

TOL_M = 0.03  # a surface more than 3 cm off the intended ground counts as a defect
EDGE_M = 0.003  # ignore samples this close to a stair edge (the surface is ambiguous there)


def _stairs(direction: str, rise: float = 5, steps: int = 6, tread: float = 35) -> dict:
    return {"type": "stairs", "direction": direction, "rise_cm": rise, "tread_cm": tread, "steps": steps}


def _flat(length: float) -> dict:
    return {"type": "flat", "length_m": length}


def _slope(direction: str, deg: float = 8, run: float = 5) -> dict:
    return {"type": "slope", "direction": direction, "run_m": run, "slope_deg": deg}


def _course(*pieces: dict) -> dict:
    return {"schema": 1, "name": "t", "speed_mps": 0.5, "grip": 1.0, "seed": 1, "note": "", "pieces": list(pieces), "patches": []}


def intended_surface(layout: dict, x: float) -> float:
    spans = layout["spans"]
    if x < spans[0]["x0"]:
        return 0.0
    for i, s in enumerate(spans):
        last = i == len(spans) - 1
        if s["x0"] <= x < s["x1"] or (last and x <= s["x1"]):
            p = s["piece"]
            if p["type"] == "stairs":
                tread, rise = p["tread_cm"] / 100, p["rise_cm"] / 100
                k = min(int(p["steps"]), int((x - s["x0"]) // tread) + 1)
                return s["z0"] + (1 if p["direction"] == "up" else -1) * k * rise
            if p["type"] == "slope":
                return s["z0"] + (s["z1"] - s["z0"]) * (x - s["x0"]) / (s["x1"] - s["x0"])
            return s["z0"]
    return spans[-1]["z1"]


def defects(course: dict, with_ledges: bool = True) -> list[tuple[float, float, float]]:
    layout = layout_course(course)
    raw = course_heights(course, layout)
    row = raw[layout["ny"] // 2]
    nodes = X_START + CELL * np.arange(layout["nx"])
    slabs = [s for s in course_slabs(course, layout) if with_ledges or s["kind"] != "ledge"]
    edges = [e for s in slabs if s["kind"] == "step" for e in (s["x0"], s["x1"])]
    bad = []
    for x in np.arange(0.0, layout["spans"][-1]["x1"] + 0.6, 0.005):
        if any(abs(x - e) < EDGE_M for e in edges):
            continue
        surface = float(np.interp(x, nodes, row))  # what the height-field gives
        for s in slabs:  # boxes stand on top of it
            if s["x0"] <= x <= s["x1"]:
                t = (x - s["x0"]) / (s["x1"] - s["x0"])
                surface = max(surface, s["top"] + (s["top1"] - s["top"]) * t)
        want = intended_surface(layout, float(x))
        if abs(surface - want) > TOL_M:
            bad.append((round(float(x), 3), round(want, 3), round(surface, 3)))
    return bad


def main() -> int:
    cases = {
        "stairs down first": _course(_stairs("down", 5, 16)),
        "stairs down 10 cm": _course(_stairs("down", 10, 8)),
        "stairs up then flat": _course(_stairs("up", 5, 8), _flat(2)),
        "stairs up last piece": _course(_stairs("up", 5, 8)),
        "slope up into stairs down": _course(_slope("up", 10, 4), _stairs("down")),
        "stairs up into slope up": _course(_stairs("up"), _slope("up")),
        "stairs up into slope down": _course(_stairs("up"), _slope("down")),
        "up then down (peak)": _course(_stairs("up"), _stairs("down")),
        "down then up (valley)": _course(_stairs("down"), _stairs("up")),
        "one single step (clean() min span)": _course(_stairs("down", 5, 1, 35)),
    }
    # Every position of the stair start relative to the 0.3 m grid.
    for k in range(10):
        cases[f"flat {0.5 + 0.1 * k:.1f} m then stairs down"] = _course(_flat(0.5 + 0.1 * k), _stairs("down"))
        cases[f"flat {0.5 + 0.1 * k:.1f} m then stairs up then flat"] = _course(_flat(0.5 + 0.1 * k), _stairs("up"), _flat(2))

    # Short staircases are the sensitive ones: the ramp is large compared with a single rise.
    for steps in (1, 2, 3):
        for k in range(0, 10, 3):
            cases[f"flat {0.5 + 0.1 * k:.1f} m then {steps} step(s) down"] = _course(_flat(0.5 + 0.1 * k), _stairs("down", 8, steps, 35))
            cases[f"flat {0.5 + 0.1 * k:.1f} m then {steps} step(s) up then flat"] = _course(_flat(0.5 + 0.1 * k), _stairs("up", 8, steps, 35), _flat(2))

    failed = 0
    for name, course in cases.items():
        bad = defects(course)
        if bad:
            failed += 1
            print(f"FAIL {name}: {len(bad)} bad samples, first at x={bad[0][0]} m (want {bad[0][1]}, got {bad[0][2]})")
        else:
            print(f"PASS {name}")

    # Prove the test can see the bug: without ledges the user's course must be flagged.
    without = defects(cases["stairs down first"], with_ledges=False)
    if not without:
        print("FAIL self-check: the test did not detect the gap when ledges are removed")
        failed += 1
    else:
        print(f"PASS self-check: without ledges the test finds {len(without)} bad samples (gap at x={without[0][0]} m)")

    print("\nALL COURSES GAP-FREE" if not failed else f"\n{failed} FAILED")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
