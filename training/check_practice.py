"""Step C7: verify sub-terrain proportions and loaded course snippets (no GPU needed).

Usage from repo root:
    uv run python training/check_practice.py training/practice_set.json
"""

from __future__ import annotations

import sys
from pathlib import Path

import mjlab  # noqa: F401  # initialize task registry before importing riglab.terrains
from riglab.terrains import CourseTerrainCfg, make_riglab_terrains_cfg


def main(argv: list[str]) -> int:
    if not argv:
        print("Usage: uv run python training/check_practice.py <practice_set.json>")
        return 1
    path = Path(argv[0])
    if not path.is_file():
        print(f"File not found: {path}")
        return 1

    cfg = make_riglab_terrains_cfg(str(path))
    total = 0.0
    course_snippets = 0
    print(f"Practice set: {path}")
    for name, sub in cfg.sub_terrains.items():
        total += sub.proportion
        print(f"  {name:24s} {sub.proportion:.6f}")
        if isinstance(sub, CourseTerrainCfg):
            course_snippets += len(sub.courses)
    print(f"  {'SUM':24s} {total:.6f}")
    print(f"Course snippets loaded: {course_snippets}")
    if abs(total - 1.0) > 1e-6:
        print("FAIL: proportions do not sum to 1.0")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
