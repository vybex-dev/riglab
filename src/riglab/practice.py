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

from riglab.course_world import CELL, START_PAD, layout_course, piece_length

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
COURSE_SHARE = 0.25
OLD_MIX_SHARE = 1.0 - PRACTICE_SHARE - FLAT_SHARE  # 0.45
MIN_FAMILY_SHARE = 0.05  # a family with a failure never gets less than this
VARIATIONS_PER_FAILURE = 4
MAX_SNIPPET_PIECES_M = 5.4  # fits in 8 m tile (spawn at 0.75 + 1.0 m start pad -> ends <= 6.4 -> 0.85 m finish pad)
TRIAGE_KINDS = ("needs_practice", "cant_see", "stretch", "beyond_robot")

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


def _is_course_crash(crash: dict) -> bool:
    c = crash.get("course")
    return isinstance(c, dict) and isinstance(c.get("pieces"), list) and len(c["pieces"]) > 0


def _triage_kind(crash: dict) -> str:
    rep = crash.get("course_report")
    if isinstance(rep, dict):
        tri = rep.get("triage")
        if isinstance(tri, dict) and tri.get("kind") in TRIAGE_KINDS:
            return str(tri["kind"])
    return "needs_practice"


def _trim_piece(piece: dict, max_len: float) -> dict | None:
    """Return a copy of piece trimmed to <= max_len, or None if it cannot fit."""
    if piece_length(piece) <= max_len + 1e-9:
        return dict(piece)
    p = dict(piece)
    ptype = p["type"]
    if ptype == "flat":
        if max_len < 0.5:
            return None
        p["length_m"] = round(max_len, 2)
        return p
    if ptype == "rough":
        if max_len < 2.0:
            return None
        p["length_m"] = round(max_len, 2)
        return p
    if ptype == "slope":
        if max_len < 1.0:
            return None
        p["run_m"] = round(max_len, 2)
        return p
    if ptype == "stairs":
        tread_m = float(p["tread_cm"]) / 100.0
        max_steps = int(math.floor((max_len + 1e-9) / tread_m))
        if max_steps < 1:
            return None
        p["steps"] = max_steps
        return p
    # mountain length is fixed by slope_deg + 1.5 m plateau
    return None


def _build_course_snippet(crash: dict) -> tuple[dict | None, str | None]:
    """Extract a <= 5.4 m snippet around the failing piece (at most 1 neighbour each side)."""
    course = crash["course"]
    pieces = course["pieces"]
    layout = layout_course(course)
    spans = layout["spans"]
    rep = crash.get("course_report") or {}
    fail_idx = int((rep.get("piece") or {}).get("index", 0))
    fail_idx = max(0, min(len(pieces) - 1, fail_idx))

    failing = _trim_piece(pieces[fail_idx], MAX_SNIPPET_PIECES_M)
    if failing is None:
        return None, f"{crash['id']}: failing {pieces[fail_idx]['type']} ({piece_length(pieces[fail_idx]):.2f} m) is not trainable in an 8 m tile"

    kept: list[tuple[int, dict, float, float]] = []
    # (orig_idx, piece_dict, orig_x0, orig_x1)
    fail_span = spans[fail_idx]
    kept.append((fail_idx, failing, fail_span["x0"], fail_span["x0"] + piece_length(failing)))
    used = piece_length(failing)

    if fail_idx - 1 >= 0:
        avail = MAX_SNIPPET_PIECES_M - used
        prev_p = _trim_piece(pieces[fail_idx - 1], avail)
        if prev_p is not None:
            ps = spans[fail_idx - 1]
            plen = piece_length(prev_p)
            # Keep the end of the previous piece right before the transition.
            kept.insert(0, (fail_idx - 1, prev_p, ps["x1"] - plen, ps["x1"]))
            used += plen

    if fail_idx + 1 < len(pieces):
        avail = MAX_SNIPPET_PIECES_M - used
        next_p = _trim_piece(pieces[fail_idx + 1], avail)
        if next_p is not None:
            ns = spans[fail_idx + 1]
            nlen = piece_length(next_p)
            kept.append((fail_idx + 1, next_p, ns["x0"], ns["x0"] + nlen))
            used += nlen

    orig_x_start = kept[0][2]
    orig_x_end = kept[-1][3]
    shift = START_PAD - orig_x_start
    snippet_end = START_PAD + sum(piece_length(item[1]) for item in kept)

    patches = []
    for p in course.get("patches", []):
        p0 = float(p["start_m"])
        p1 = p0 + float(p["length_m"])
        if p1 <= orig_x_start + 1e-6 or p0 >= orig_x_end - 1e-6:
            continue
        ns = max(START_PAD, p0 + shift)
        ne = min(snippet_end, p1 + shift)
        s_snap = round(round(ns / CELL) * CELL, 1)
        e_snap = round(round(ne / CELL) * CELL, 1)
        if e_snap - s_snap >= CELL - 1e-6:
            new_p = {"start_m": s_snap, "length_m": round(e_snap - s_snap, 1), "grip": float(p["grip"])}
            if p.get("label"):
                new_p["label"] = p["label"]
            patches.append(new_p)

    snippet = {
        "schema": 1,
        "name": f"{course.get('name', 'course')} (snippet)",
        "speed_mps": float(course.get("speed_mps", 0.5)),
        "grip": float(course.get("grip", 1.0)),
        "seed": int(course.get("seed", 1)),
        "note": f"snippet from {crash['id']}",
        "pieces": [item[1] for item in kept],
        "patches": patches,
    }
    return snippet, None


def _jitter_course(course: dict, rng: random.Random, k: int) -> dict:
    """Small variation of a course snippet: rise +-1 cm, slope +-1.5 deg, bumps +-0.7 cm, patch +-0.6 m & +-0.1 grip."""
    c = json.loads(json.dumps(course))
    for p in c["pieces"]:
        ptype = p["type"]
        if ptype == "stairs":
            p["rise_cm"] = round(_clamp(float(p["rise_cm"]) + rng.uniform(-1.0, 1.0), (1.0, 15.0)), 1)
        elif ptype == "slope":
            p["slope_deg"] = round(_clamp(float(p["slope_deg"]) + rng.uniform(-1.5, 1.5), (0.0, 30.0)), 1)
        elif ptype == "mountain":
            new_deg = round(_clamp(float(p["slope_deg"]) + rng.uniform(-1.5, 1.5), (3.0, 30.0)), 1)
            candidate = dict(p, slope_deg=new_deg)
            if piece_length(candidate) <= MAX_SNIPPET_PIECES_M + 1e-6:
                p["slope_deg"] = new_deg
            p["rough_cm"] = round(_clamp(float(p["rough_cm"]) + rng.uniform(-0.7, 0.7), (0.0, 10.0)), 1)
        elif ptype == "rough":
            p["rough_cm"] = round(_clamp(float(p["rough_cm"]) + rng.uniform(-0.7, 0.7), (0.0, 10.0)), 1)

    total_end = START_PAD + sum(piece_length(p) for p in c["pieces"])
    for p in c.get("patches", []):
        s = float(p["start_m"]) + rng.uniform(-0.6, 0.6)
        s = max(0.0, min(total_end - float(p["length_m"]), s))
        p["start_m"] = round(round(s / CELL) * CELL, 1)
        p["grip"] = round(_clamp(float(p["grip"]) + rng.uniform(-0.1, 0.1), (0.05, 1.5)), 2)

    c["seed"] = int(c.get("seed", 1)) + 1000 * (k + 1)
    c["note"] = (c.get("note") or "") + f" (variation {k + 1})"
    return c


def build_practice_set(
    crashes: list[dict],
    fixed_tests: dict | None = None,
    seed: int = 1,
    include_stretch: bool = False,
) -> dict:
    """Make the practice set from exported crashes (newest 'seed' only affects the variations)."""
    rng = random.Random(seed)
    course_rng = random.Random(seed)
    legacy_crashes = [c for c in crashes if not _is_course_crash(c)]
    course_crashes = [c for c in crashes if _is_course_crash(c)]

    failed, variations = [], []
    for i, crash in enumerate(legacy_crashes):
        f = _case(crash, f"fail-{i:03d}", crash["challenge"])
        failed.append(f)
        for k in range(VARIATIONS_PER_FAILURE):
            variations.append(_case(crash, f"fail-{i:03d}-v{k + 1}", _jitter(crash["challenge"], rng, k)))

    triage_counts = {k: 0 for k in TRIAGE_KINDS}
    course_cases = []
    course_variations = []
    skipped_warnings: list[str] = []

    for i, crash in enumerate(course_crashes):
        kind = _triage_kind(crash)
        triage_counts[kind] = triage_counts.get(kind, 0) + 1
        if kind == "beyond_robot":
            skipped_warnings.append(f"{crash['id']}: skipped (triage=beyond_robot)")
            continue
        if kind == "stretch" and not include_stretch:
            skipped_warnings.append(f"{crash['id']}: skipped (triage=stretch; pass --include-stretch to include)")
            continue
        snippet, warn = _build_course_snippet(crash)
        if snippet is None:
            if warn:
                skipped_warnings.append(warn)
            continue
        case_id = f"course-{i:03d}"
        course_cases.append(
            {
                "id": case_id,
                "triage": kind,
                "course": snippet,
                "from_crash": crash["id"],
                "reason": crash.get("reason"),
            }
        )
        for k in range(VARIATIONS_PER_FAILURE):
            course_variations.append(
                {
                    "id": f"{case_id}-v{k + 1}",
                    "triage": kind,
                    "course": _jitter_course(snippet, course_rng, k),
                    "from_crash": crash["id"],
                    "reason": crash.get("reason"),
                }
            )

    fixed: dict[str, list[str]] = {}
    for name, cases in (fixed_tests or {}).get("tests", {}).items():
        step = max(1, len(cases) // 20)  # 20 older cases of each test stay in the set
        fixed[name] = [c["id"] for c in cases[::step][:20]]

    focus = focus_from(failed)
    mix = mix_from(focus)
    source = {
        "crashes": len(crashes),
        "policies": sorted({c.get("policy", {}).get("id", "?") for c in crashes}),
        "reasons": {r: sum(1 for c in crashes if c.get("reason") == r) for r in sorted({c.get("reason") for c in crashes})},
    }

    doc: dict = {
        "schema": 1,
        "created": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source": source,
        "failed": failed,
        "variations": variations,
        "fixed": fixed,
        "walking": {"flat_share": FLAT_SHARE},
        "focus": focus,
        "mix": mix,
        "too_hard": [],  # filled in later: a case that still fails 95% of the time after practice
    }

    if course_crashes:
        source["triage"] = triage_counts
    if course_cases:
        mix["courses"] = COURSE_SHARE
        mix["old_mix"] = round(mix["old_mix"] - COURSE_SHARE, 4)
        doc["course_cases"] = course_cases
        doc["course_variations"] = course_variations
    if skipped_warnings:
        doc["course_warnings"] = skipped_warnings

    return doc


def load_practice(path: str | Path | None) -> dict | None:
    """What training calls. None (or no failures) means: train exactly as before."""
    if not path:
        return None
    doc = json.loads(Path(path).read_text())
    if doc.get("schema") != 1 or (not doc.get("focus") and not doc.get("course_cases")):
        return None
    return doc


def degrees_to_slope(deg: float) -> float:
    return round(math.tan(math.radians(deg)), 3)
