"""Phase 4, step 5: build the practice set from exported browser crashes.

Usage (Mac or Kaggle; no GPU and no mjlab needed):
    uv run python tests/build_practice_set.py path/to/riglab_crashes.json [more.json ...]
Writes training/practice_set.json and prints what training will focus on.
Leaves tests/terrain_tests.json untouched (it is only read).
"""

import json
import sys
from pathlib import Path

from riglab.practice import build_practice_set, read_crashes

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "training" / "practice_set.json"
FIXED = ROOT / "tests" / "terrain_tests.json"
MIN_CRASHES = 5


def main(argv: list[str]) -> int:
    include_stretch = "--include-stretch" in argv
    paths = [a for a in argv if a != "--include-stretch"]
    if not paths:
        print(__doc__)
        return 1
    missing = [p for p in paths if not Path(p).is_file()]
    if missing:
        print("File not found:", ", ".join(missing))
        return 1
    try:
        crashes = read_crashes(paths)
    except json.JSONDecodeError:
        print("One of those files is not valid JSON. Use the file saved by Crash log > Export JSON.")
        return 1
    if not crashes:
        print("No crash records found in those files. Export them from the web app (Crash log > Export JSON).")
        return 1
    fixed = json.loads(FIXED.read_text()) if FIXED.exists() else None
    ps = build_practice_set(crashes, fixed, include_stretch=include_stretch)
    warnings = ps.pop("course_warnings", [])
    OUT.write_text(json.dumps(ps, indent=1))

    print(f"wrote {OUT}")
    print(f"  crashes: {ps['source']['crashes']}  policies: {ps['source']['policies']}  reasons: {ps['source']['reasons']}")
    print(f"  failed cases: {len(ps['failed'])}   variations: {len(ps['variations'])}   older fixed cases: {sum(len(v) for v in ps['fixed'].values())}")
    if "triage" in ps["source"]:
        print("  course triage:")
        for kind, count in ps["source"]["triage"].items():
            print(f"    {kind:14s} {count}")
    if ps.get("course_cases"):
        print(f"  course cases: {len(ps['course_cases'])}   course variations: {len(ps['course_variations'])}")
    print("  training will practise:")
    for fam, f in ps["focus"].items():
        ranges = ", ".join(f"{k} {v[0]}-{v[1]}" for k, v in f.items() if k != "count")
        print(f"    {fam:12s} {f['count']} failure(s)   {ranges}   share {ps['mix']['practice'][fam]:.0%}")
    if "courses" in ps["mix"]:
        print(f"    {'courses':12s} {len(ps['course_cases'])} case(s)   share {ps['mix']['courses']:.0%}")
    print(f"    old ground mix {ps['mix']['old_mix']:.0%}   flat walking {ps['mix']['flat']:.0%}")
    for w in warnings:
        print(f"WARNING: {w}")
    if len(crashes) < MIN_CRASHES:
        print(f"\nWARNING: only {len(crashes)} crash(es). With so few the practice ranges are narrow guesses;")
        print(f"         {MIN_CRASHES}+ crashes from different challenges give a safer run.")
    flat_only = not ps["focus"] and not ps.get("course_cases")
    if flat_only:
        print("\nNote: all crashes were on flat ground, so there is no ground to focus on; training would be unchanged.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
