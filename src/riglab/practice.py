"""Phase 4, step 5: the practice set.

The browser exports crashes (riglab_crashes.json). This file turns them into a practice set and
into the terrain mix that the next training run uses. It needs no mjlab, so it also runs on the Mac.

A practice set holds, as the Plan says:
  failed      the exact failed cases (browser challenge format, with seeds)
  variations  small changes of each failed case (a few mm, a few degrees, other seeds)
  fixed       ids of older fixed test cases (tests/terrain_tests.json) that must keep passing
  walking     a share of plain flat walking
and a `mix`: how training splits its ground between focused practice ground, the old
ground mix and flat walking. The failures narrow the parameter ranges of the practice ground.

Only ground SHAPE is practised (stair height, slope angle, bump size). The browser also lets you
change grip and speed; training does not randomise grip, and speed is already random, so those
fields are kept in the cases but not used for training.
"""

from __future__ import annotations

import json
import math
import random
from datetime import datetime, timezone
from pathlib import Path

# Same limits as web/src/challenge.ts (what the policy was trained on).
LIMITS = {
    "rise_cm": (3.0, 8.0),
    "slope_deg": (0.0, 15.0),
    "mountain_slope_deg": (5.0, 15.0),
    "rough_cm": (0.0, 5.0),
    "speed_mps": (0.0, 1.0),
}

FAMILIES = ("stairs_up", "stairs_down", "slope_up", "slope_down", "mountain", "rough")

# Training mix: share for focused practice ground, flat walking and the old mix.
PRACTICE_SHARE = 0.40
FLAT_SHARE = 0.15
OLD_MIX_SHARE = 1.0 - PRACTICE_SHARE - FLAT_SHARE  # 0.45
MIN_FAMILY_SHARE = 0.05  # a family with a failure never gets less than this
VARIATIONS_PER_FAILURE = 4

# Padding added around the failed values when the practice ranges are made.
PAD = {"rise_cm": 1.0, "slope_deg": 2.0, "rough_cm": 1.0}


def _clamp(v: float, lo_hi: tuple[float, float]) -> float:
    return min(lo_hi[1], max(lo_hi[0], v))


def family_of(challenge: dict) -> str:
    ground = challenge.get("ground", "flat")
    if ground in ("stairs", "slope"):
        return f"{ground}_{'down' if challenge.get('direction') == 'down' else 'up'}"
    return ground  # mountain, rough or flat


def read_crashes(paths: list[str | Path]) -> list[dict]:
    """Read one or more riglab_crashes.json files. The same crash id is only kept once."""
    seen: dict[str, dict] = {}
    for p in paths:
        doc = json.loads(Path(p).read_text())
        items = doc if isinstance(doc, list) else doc.get("crashes", [])
        for c in items:
            if isinstance(c, dict) and c.get("schema") == 1 and "challenge" in c and "id" in c:
                seen[c["id"]] = c
    return list(seen.values())


def _case(crash: dict, name: str, challenge: dict) -> dict:
    return {
        "id": name,
        "family": family_of(challenge),
        "challenge": challenge,
        "from_crash": crash["id"],
        "reason": crash.get("reason"),
    }


def _jitter(challenge: dict, rng: random.Random, k: int) -> dict:
    """A small change of a failed case: same kind of ground, a little different."""
    c = dict(challenge)
    fam = family_of(c)
    if fam.startswith("stairs"):
        c["rise_cm"] = round(_clamp(c["rise_cm"] + rng.uniform(-1.0, 1.0), LIMITS["rise_cm"]), 1)
    if fam.startswith("slope"):
        c["slope_deg"] = round(_clamp(c["slope_deg"] + rng.uniform(-1.5, 1.5), LIMITS["slope_deg"]), 1)
    if fam == "mountain":
        c["slope_deg"] = round(_clamp(c["slope_deg"] + rng.uniform(-1.5, 1.5), LIMITS["mountain_slope_deg"]), 1)
    if fam in ("mountain", "rough"):
        c["rough_cm"] = round(_clamp(c["rough_cm"] + rng.uniform(-0.7, 0.7), LIMITS["rough_cm"]), 1)
    c["speed_mps"] = round(_clamp(c["speed_mps"] + rng.uniform(-0.1, 0.1), LIMITS["speed_mps"]), 2)
    c["seed"] = int(c["seed"]) + 1000 * (k + 1)
    c["note"] = (c.get("note") or "") + f" (variation {k + 1})"
    return c


def _range(values: list[float], key: str, limit: tuple[float, float]) -> list[float]:
    """The padded range around the failed values, at least 2 units wide for slopes, 1 for others."""
    lo, hi = min(values) - PAD[key], max(values) + PAD[key]
    lo, hi = _clamp(lo, limit), _clamp(hi, limit)
    need = 2.0 if key == "slope_deg" else 1.0
    if hi - lo < need:  # keep the range from collapsing at a limit
        lo, hi = (limit[0], min(limit[1], limit[0] + need)) if lo <= limit[0] else (max(limit[0], limit[1] - need), limit[1])
    return [round(lo, 2), round(hi, 2)]


def focus_from(failed: list[dict]) -> dict:
    """Per family: how many failures, and the parameter ranges around them."""
    out: dict[str, dict] = {}
    for fam in FAMILIES:
        cs = [f["challenge"] for f in failed if f["family"] == fam]
        if not cs:
            continue
        entry: dict = {"count": len(cs)}
        if fam.startswith("stairs"):
            entry["rise_cm"] = _range([c["rise_cm"] for c in cs], "rise_cm", LIMITS["rise_cm"])
        if fam.startswith("slope"):
            entry["slope_deg"] = _range([c["slope_deg"] for c in cs], "slope_deg", LIMITS["slope_deg"])
        if fam == "mountain":
            entry["slope_deg"] = _range([c["slope_deg"] for c in cs], "slope_deg", LIMITS["mountain_slope_deg"])
        if fam in ("mountain", "rough"):
            entry["rough_cm"] = _range([c["rough_cm"] for c in cs], "rough_cm", LIMITS["rough_cm"])
        out[fam] = entry
    return out


def mix_from(focus: dict) -> dict:
    """Shares of the training ground. They add up to 1.

    Practice families split PRACTICE_SHARE by failure count (each at least MIN_FAMILY_SHARE);
    the old mix keeps OLD_MIX_SHARE; flat walking keeps FLAT_SHARE. With no failures the
    practice share goes back to the old mix, so training is unchanged.
    """
    if not focus:
        return {"practice": {}, "old_mix": 1.0 - FLAT_SHARE, "flat": FLAT_SHARE}
    total = sum(f["count"] for f in focus.values())
    shares = {fam: max(MIN_FAMILY_SHARE, PRACTICE_SHARE * f["count"] / total) for fam, f in focus.items()}
    scale = min(1.0, PRACTICE_SHARE / sum(shares.values())) if sum(shares.values()) > PRACTICE_SHARE else 1.0
    shares = {k: round(v * scale, 4) for k, v in shares.items()}
    old = round(1.0 - FLAT_SHARE - sum(shares.values()), 4)
    return {"practice": shares, "old_mix": old, "flat": FLAT_SHARE}


def build_practice_set(crashes: list[dict], fixed_tests: dict | None = None, seed: int = 1) -> dict:
    """Make the practice set from exported crashes (newest 'seed' only affects the variations)."""
    rng = random.Random(seed)
    failed, variations = [], []
    for i, crash in enumerate(crashes):
        f = _case(crash, f"fail-{i:03d}", crash["challenge"])
        failed.append(f)
        for k in range(VARIATIONS_PER_FAILURE):
            variations.append(_case(crash, f"fail-{i:03d}-v{k + 1}", _jitter(crash["challenge"], rng, k)))

    fixed: dict[str, list[str]] = {}
    for name, cases in (fixed_tests or {}).get("tests", {}).items():
        step = max(1, len(cases) // 20)  # 20 older cases of each test stay in the set
        fixed[name] = [c["id"] for c in cases[::step][:20]]

    focus = focus_from(failed)
    return {
        "schema": 1,
        "created": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source": {
            "crashes": len(crashes),
            "policies": sorted({c.get("policy", {}).get("id", "?") for c in crashes}),
            "reasons": {r: sum(1 for c in crashes if c.get("reason") == r) for r in sorted({c.get("reason") for c in crashes})},
        },
        "failed": failed,
        "variations": variations,
        "fixed": fixed,
        "walking": {"flat_share": FLAT_SHARE},
        "focus": focus,
        "mix": mix_from(focus),
        "too_hard": [],  # filled in later: a case that still fails 95% of the time after practice
    }


def load_practice(path: str | Path | None) -> dict | None:
    """What training calls. None (or no failures) means: train exactly as before."""
    if not path:
        return None
    doc = json.loads(Path(path).read_text())
    if doc.get("schema") != 1 or not doc.get("focus"):
        return None
    return doc


def degrees_to_slope(deg: float) -> float:
    return round(math.tan(math.radians(deg)), 3)
