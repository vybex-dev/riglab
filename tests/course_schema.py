"""Checks the Python side against the shared schemas (schema/course.schema.json, schema/challenge.schema.json).

The schema is written from web/src/course.ts by `cd web && node tools/course_schema.mjs`, so a
limit that changes in TypeScript but not here shows up as a failure. Run from the repo root:
    uv run python tests/course_schema.py
No third-party packages: it uses a small validator for the keywords the schema uses.
"""

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from riglab.course_world import CELL, START_PAD  # noqa: E402
from riglab.practice import LIMITS  # noqa: E402


def validate(schema: dict, value, path: str = "$") -> list[str]:
    """Return a list of problems (empty means valid). Mirrors validate() in web/tools/course_schema.mjs."""
    bad: list[str] = []
    if "const" in schema and value != schema["const"]:
        bad.append(f"{path}: expected {schema['const']!r}")
    if "enum" in schema and value not in schema["enum"]:
        bad.append(f"{path}: not one of {schema['enum']}")
    if "oneOf" in schema:
        hits = sum(1 for s in schema["oneOf"] if not validate(s, value, path))
        return bad + ([] if hits == 1 else [f"{path}: matches {hits} piece types, expected 1"])
    t = schema.get("type")
    is_num = isinstance(value, (int, float)) and not isinstance(value, bool)
    if t == "integer" and not (is_num and float(value).is_integer()):
        return bad + [f"{path}: not an integer"]
    if t == "number" and not is_num:
        return bad + [f"{path}: not a number"]
    if t == "string" and not isinstance(value, str):
        return bad + [f"{path}: not a string"]
    if t == "array" and not isinstance(value, list):
        return bad + [f"{path}: not a list"]
    if t == "object" and not isinstance(value, dict):
        return bad + [f"{path}: not an object"]
    if is_num:
        if "minimum" in schema and value < schema["minimum"] - 1e-9:
            bad.append(f"{path}: {value} below {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"] + 1e-9:
            bad.append(f"{path}: {value} above {schema['maximum']}")
    if isinstance(value, str) and "maxLength" in schema and len(value) > schema["maxLength"]:
        bad.append(f"{path}: longer than {schema['maxLength']}")
    if isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            bad.append(f"{path}: fewer than {schema['minItems']} items")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            bad.append(f"{path}: more than {schema['maxItems']} items")
        if "items" in schema:
            for i, v in enumerate(value):
                bad += validate(schema["items"], v, f"{path}[{i}]")
    if t == "object" and isinstance(value, dict):
        bad += [f"{path}: missing {k}" for k in schema.get("required", []) if k not in value]
        for k, v in value.items():
            if k in schema.get("properties", {}):
                bad += validate(schema["properties"][k], v, f"{path}.{k}")
            elif schema.get("additionalProperties") is False:
                bad.append(f"{path}: unknown field {k}")
    return bad


def main() -> int:
    schema = json.loads((ROOT / "schema" / "course.schema.json").read_text())
    fixtures = json.loads((ROOT / "tests" / "course_fixtures.json").read_text())["fixtures"]
    failures = []

    # The geometry constants Python uses must equal the ones in the schema.
    limits = schema["x-limits"]
    if abs(limits["cell_m"] - CELL) > 1e-9:
        failures.append(f"CELL {CELL} != schema cell_m {limits['cell_m']}")
    if abs(limits["start_pad_m"] - START_PAD) > 1e-9:
        failures.append(f"START_PAD {START_PAD} != schema start_pad_m {limits['start_pad_m']}")

    # The Challenge schema: Python's trained-range LIMITS (practice.py) must equal the ones in challenge.ts.
    challenge = json.loads((ROOT / "schema" / "challenge.schema.json").read_text())
    props = challenge["properties"]
    for key, (lo, hi) in LIMITS.items():
        if key == "mountain_slope_deg":
            trained = props["slope_deg"]["x-trained-range-mountain"]
        else:
            trained = props[key]["x-trained-range"]
        if abs(trained[0] - lo) > 1e-9 or abs(trained[1] - hi) > 1e-9:
            failures.append(f"LIMITS[{key!r}] = {(lo, hi)} but challenge.ts says {tuple(trained)}")
    default = {k: v["default"] for k, v in props.items()}
    problems = validate(challenge, default)
    print(("FAIL " if problems else "PASS ") + "challenge defaults")
    failures += problems
    if not validate(challenge, {**default, "ground": "lava"}):
        failures.append("challenge schema accepted an unknown ground")

    for fx in fixtures:
        problems = validate(schema, fx["course"])
        print(("FAIL " if problems else "PASS ") + f"fixture: {fx['name']}")
        failures += [f"{fx['name']}: {p}" for p in problems]

    # The schema must be able to say no.
    broken = json.loads(json.dumps(fixtures[0]["course"]))
    broken["pieces"] = [{"type": "stairs", "direction": "up", "rise_cm": 99, "tread_cm": 35, "steps": 6}]
    if not validate(schema, broken):
        failures.append("schema accepted a 99 cm stair rise")

    for f in failures:
        print("  " + f)
    print("\nALL COURSES AND LIMITS MATCH THE SCHEMAS" if not failures else f"\n{len(failures)} PROBLEM(S)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
