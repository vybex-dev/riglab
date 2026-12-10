"""Pure-Python course ground builder mirroring web/src/courseGround.ts.

Imports only numpy and the Python standard library (never mjlab or mujoco at module
top level) so it can run on a laptop with no GPU and verify byte-exact parity against
the browser builder via ground_hash.
"""

from __future__ import annotations

import math
from typing import Callable

import numpy as np

START_PAD = 1.0
CELL = 0.3
LANE_HALF = 3.0
X_START = -1.5
FINISH_PAD = 3.0
GOAL_BEYOND = 1.0
BUMP_STEP = 0.01
MOUNTAIN_HEIGHT_M = 1.2
MOUNTAIN_PLATEAU = 1.5
NY = 21


def _js_round(x: float) -> int:
    """Match JavaScript's Math.round(x) (half toward +infinity)."""
    return int(math.floor(x + 0.5))


def _imul(a: int, b: int) -> int:
    """Match JavaScript's Math.imul(a, b) (32-bit integer multiply)."""
    res = ((a & 0xFFFFFFFF) * (b & 0xFFFFFFFF)) & 0xFFFFFFFF
    return res - 0x100000000 if res & 0x80000000 else res


def seeded_random(seed: int) -> Callable[[], float]:
    """Port of mulberry32 (seededRandom) from web/src/terrain.ts."""
    a = int(seed) & 0xFFFFFFFF

    def _next() -> float:
        nonlocal a
        a = (a + 0x6D2B79F5) & 0xFFFFFFFF
        t = a
        t = _imul(t ^ (t >> 15), t | 1) & 0xFFFFFFFF
        t = (t ^ (t + _imul(t ^ (t >> 7), t | 61))) & 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0

    return _next


def piece_length(piece: dict) -> float:
    """Horizontal length along x of a single course piece in metres."""
    ptype = piece["type"]
    if ptype in ("flat", "rough"):
        return float(piece["length_m"])
    if ptype == "slope":
        return float(piece["run_m"])
    if ptype == "stairs":
        return float(piece["steps"]) * float(piece["tread_cm"]) / 100.0
    if ptype == "mountain":
        rad = math.radians(float(piece["slope_deg"]))
        return MOUNTAIN_HEIGHT_M / max(math.tan(rad), 1e-4) + MOUNTAIN_PLATEAU
    raise ValueError(f"Unknown piece type: {ptype}")


def layout_course(course: dict) -> dict:
    """Compute piece spans, goal_x, x_end, and grid dimensions for a course."""
    x = START_PAD
    z = 0.0
    spans = []

    for index, piece in enumerate(course["pieces"]):
        length = piece_length(piece)
        dz = 0.0
        ptype = piece["type"]
        if ptype == "slope":
            tan = math.tan(math.radians(float(piece["slope_deg"])))
            sign = 1.0 if piece.get("direction", "up") == "up" else -1.0
            dz = sign * float(piece["run_m"]) * tan
        elif ptype == "stairs":
            rise = float(piece["steps"]) * float(piece["rise_cm"]) / 100.0
            sign = 1.0 if piece.get("direction", "up") == "up" else -1.0
            dz = sign * rise
        elif ptype == "mountain":
            dz = MOUNTAIN_HEIGHT_M

        x0 = x
        x1 = x + length
        z0 = z
        z1 = z + dz
        spans.append(
            {
                "index": index,
                "type": ptype,
                "x0": x0,
                "x1": x1,
                "z0": z0,
                "z1": z1,
                "piece": piece,
            }
        )
        x = x1
        z = z1

    goal_x = round((x + GOAL_BEYOND) * 10000.0) / 10000.0
    end_pad = x + FINISH_PAD
    x_end = round(math.ceil((end_pad - 1e-9) / CELL) * CELL * 10.0) / 10.0
    nx = _js_round((x_end - X_START) / CELL) + 1
    patches = [dict(p) for p in course.get("patches", [])]
    return {
        "spans": spans,
        "patches": patches,
        "goal_x": goal_x,
        "x_end": x_end,
        "nx": nx,
        "ny": NY,
    }


def _grip_at_layout(course: dict, layout: dict, x: float) -> tuple[float, bool, int | None]:
    for i, patch in enumerate(layout["patches"]):
        start = float(patch["start_m"])
        length = float(patch["length_m"])
        if x >= start - 1e-9 and x < start + length - 1e-9:
            return float(patch["grip"]), True, i
    return float(course.get("grip", 1.0)), False, None


def course_heights(course: dict, layout: dict | None = None) -> np.ndarray:
    """Compute the (ny, nx) height grid in metres, matching courseHeights() exactly."""
    if layout is None:
        layout = layout_course(course)
    spans = layout["spans"]
    nx = layout["nx"]
    ny = layout["ny"]
    raw = np.zeros((ny, nx), dtype=np.float64)
    rand = seeded_random(int(course.get("seed", 1)))
    last_span = spans[-1]

    def draw_bump(rough_cm: float) -> float:
        levels = max(1, _js_round(rough_cm / 100.0 / BUMP_STEP))
        return (math.floor(rand() * (2 * levels + 1)) - levels) * BUMP_STEP

    for ix in range(nx):
        x = X_START + ix * CELL
        owner = None
        for i, s in enumerate(spans):
            is_last = i == len(spans) - 1
            if x >= s["x0"] - 1e-9 and (x <= s["x1"] + 1e-9 if is_last else x < s["x1"] - 1e-9):
                owner = s
                break

        # The last grid sample in front of a stairs-DOWN piece is lowered to the staircase's bottom, so the
        # steep ramp the height-field draws there sits entirely under the entry ledge (see course_slabs).
        pre_stairs_low = None
        if owner is None or owner["piece"]["type"] != "stairs":
            for sp in spans:
                sp_p = sp["piece"]
                if (
                    sp_p["type"] == "stairs"
                    and sp_p.get("direction", "up") == "down"
                    and sp["x0"] - CELL - 1e-9 <= x < sp["x0"] - 1e-9
                ):
                    pre_stairs_low = min(sp["z0"], sp["z1"])

        for iy in range(ny):
            if pre_stairs_low is not None:
                h = pre_stairs_low
            elif owner is None:
                h = 0.0 if x < spans[0]["x0"] - 1e-9 else last_span["z1"]
            else:
                p = owner["piece"]
                ptype = p["type"]
                if ptype == "flat":
                    h = owner["z0"]
                elif ptype == "slope":
                    frac = (x - owner["x0"]) / max(owner["x1"] - owner["x0"], 1e-9)
                    h = owner["z0"] + (owner["z1"] - owner["z0"]) * frac
                elif ptype == "stairs":
                    h = min(owner["z0"], owner["z1"])
                elif ptype == "mountain":
                    run = owner["x1"] - owner["x0"] - MOUNTAIN_PLATEAU
                    frac = min(1.0, max(0.0, (x - owner["x0"]) / max(run, 1e-9)))
                    base = owner["z0"] + MOUNTAIN_HEIGHT_M * frac
                    lip_x = owner["x0"] + run
                    rough_cm = float(p.get("rough_cm", 0.0))
                    on_climb = x >= owner["x0"] + 0.2 - 1e-9 and x <= lip_x - 0.2 + 1e-9
                    bump = draw_bump(rough_cm) if (rough_cm > 0.0 and on_climb) else 0.0
                    val = base + bump
                    h = max(val, owner["z0"] + MOUNTAIN_HEIGHT_M) if x > lip_x - 0.2 + 1e-9 else val
                elif ptype == "rough":
                    rough_cm = float(p.get("rough_cm", 0.0))
                    bump = draw_bump(rough_cm) if rough_cm > 0.0 else 0.0
                    h = owner["z0"] + bump
                else:
                    h = owner["z0"]
            raw[iy, ix] = h

    return raw


def _surface_base_at(spans: list[dict], x: float) -> float:
    """Ideal ground height (no bumps) at world x, whichever piece (or pad) owns it."""
    if x < spans[0]["x0"]:
        return 0.0
    for sp in spans:
        if x < sp["x1"]:
            return _base_surface(sp, x, sp["z0"])
    return spans[-1]["z1"]


def _base_surface(span: dict | None, x: float, pad_z: float) -> float:
    """Ideal ground height (no bumps) of a piece at world x. None = the flat pads at either end."""
    if span is None:
        return pad_z
    ptype = span["piece"]["type"]
    if ptype == "stairs":
        return span["z1"]
    if ptype == "slope":
        frac = (x - span["x0"]) / max(span["x1"] - span["x0"], 1e-9)
        return span["z0"] + (span["z1"] - span["z0"]) * min(1.0, max(0.0, frac))
    if ptype == "mountain":
        run = span["x1"] - span["x0"] - MOUNTAIN_PLATEAU
        frac = (x - span["x0"]) / max(run, 1e-9)
        return span["z0"] + MOUNTAIN_HEIGHT_M * min(1.0, max(0.0, frac))
    return span["z0"]  # flat and rough: level at the piece's start height


def course_slabs(course: dict, layout: dict | None = None) -> list[dict]:
    """Build the solid boxes of a course: one per stair tread, plus "ledge" wedges.

    Mirrors courseSlabs() in courseGround.ts. The height-field only has a sample every CELL = 0.3 m and
    MuJoCo joins samples with straight lines. Under a staircase we store its LOW end, so a staircase that
    starts/ends at a different height than its neighbour turns the one cell beside it into a steep ramp
    that is cut out of the neighbour's ground (stairs down: the pad before the first step is eaten away;
    stairs up: a pit opens after the top step). A ledge is a box whose top follows the neighbour's real
    surface across that cell, burying the ramp. Each slab has x0, x1, top (height at x0) and top1 (height
    at x1); tread tops are flat (top == top1), ledges may be tilted.
    """
    if layout is None:
        layout = layout_course(course)
    spans = layout["spans"]
    slabs = []
    for span in spans:
        p = span["piece"]
        if p["type"] != "stairs":
            continue
        tread = float(p["tread_cm"]) / 100.0
        rise = float(p["rise_cm"]) / 100.0
        steps = int(p["steps"])
        down = p.get("direction", "up") != "up"
        sign = -1.0 if down else 1.0
        for i in range(1, steps + 1):
            x0 = span["x0"] + (i - 1) * tread
            x1 = span["x0"] + i * tread
            top = span["z0"] + sign * i * rise
            cx = (x0 + x1) / 2.0
            grip, from_patch, _ = _grip_at_layout(course, layout, cx)
            slabs.append(
                {
                    "name": f"p{span['index']}_step{i}",
                    "piece_index": span["index"],
                    "step": i,
                    "x0": x0,
                    "x1": x1,
                    "top": top,
                    "top1": top,
                    "grip": grip,
                    "from_patch": from_patch,
                    "kind": "step",
                }
            )

        idx = span["index"]
        prev = spans[idx - 1] if idx > 0 else None
        nxt = spans[idx + 1] if idx < len(spans) - 1 else None
        is_last = idx == len(spans) - 1

        def add_ledge(tag: str, x0: float, x1: float, top: float, top1: float) -> None:
            if x1 - x0 < 1e-4:
                return
            grip, from_patch, _ = _grip_at_layout(course, layout, (x0 + x1) / 2.0)
            slabs.append(
                {
                    "name": f"p{idx}_{tag}",
                    "piece_index": idx,
                    "step": 0,
                    "x0": x0,
                    "x1": x1,
                    "top": top,
                    "top1": top1,
                    "grip": grip,
                    "from_patch": from_patch,
                    "kind": "ledge",
                }
            )

        # Entry ledge: stairs DOWN. The last grid sample before x0 is lowered (see course_heights), so the ramp
        # runs from the sample before that one down to it. The ledge starts there and covers the whole ramp.
        if down and not (prev is not None and prev["piece"]["type"] == "stairs"):
            ix_a = math.ceil((span["x0"] - X_START) / CELL - 1e-9) - 1  # the lowered sample
            x_ramp = X_START + (ix_a - 1) * CELL  # where the ramp starts
            if ix_a >= 1 and x_ramp < span["x0"] - 1e-6:
                add_ledge("in", x_ramp, span["x0"], _surface_base_at(spans, x_ramp), span["z0"])

        # Exit ledge: stairs UP, from x1 to the first grid sample that belongs to the next piece.
        if (not down) and not (nxt is not None and nxt["piece"]["type"] == "stairs"):
            if is_last:  # the last piece owns the sample at x1 itself
                ix_d = math.floor((span["x1"] - X_START) / CELL + 1e-9) + 1
            else:
                ix_d = math.ceil((span["x1"] - X_START) / CELL - 1e-9)
            x_d = X_START + ix_d * CELL
            if x_d > span["x1"] + 1e-6:
                add_ledge("out", span["x1"], x_d, span["z1"], _surface_base_at(spans, x_d) if nxt is not None else span["z1"])
    return slabs


def slab_box(s: dict, safety_z: float) -> dict:
    """Box geometry for a slab (mirrors slabBox() in courseGround.ts). quat is [w, x, y, z] or None."""
    dx = s["x1"] - s["x0"]
    dz = s["top1"] - s["top"]
    if abs(dz) < 1e-9:
        return {
            "cx": (s["x0"] + s["x1"]) / 2.0,
            "cz": (s["top"] + safety_z) / 2.0,
            "hx": dx / 2.0,
            "hz": (s["top"] - safety_z) / 2.0,
            "quat": None,
        }
    length = math.hypot(dx, dz)
    theta = math.atan2(dz, dx)
    thick = max(s["top"], s["top1"]) - safety_z
    xm = (s["x0"] + s["x1"]) / 2.0
    zm = (s["top"] + s["top1"]) / 2.0
    beta = -theta
    return {
        "cx": xm + math.sin(theta) * thick / 2.0,
        "cz": zm - math.cos(theta) * thick / 2.0,
        "hx": length / 2.0,
        "hz": thick / 2.0,
        "quat": [math.cos(beta / 2.0), 0.0, math.sin(beta / 2.0), 0.0],
    }


def course_zones(
    course: dict,
    layout: dict | None = None,
    raw: np.ndarray | None = None,
) -> list[dict]:
    """Cut the height-field grid into friction zones along snapped patch edges."""
    if layout is None:
        layout = layout_course(course)
    if raw is None:
        raw = course_heights(course, layout)

    nx = layout["nx"]
    ny = layout["ny"]
    base_grip = float(course.get("grip", 1.0))
    cuts = []
    cursor = 0

    for i, patch in enumerate(layout["patches"]):
        start_m = float(patch["start_m"])
        length_m = float(patch["length_m"])
        c_start = max(0, min(nx - 1, _js_round((start_m - X_START) / CELL)))
        c_end = max(c_start + 1, min(nx - 1, _js_round((start_m + length_m - X_START) / CELL)))
        if c_start > cursor:
            cuts.append((cursor, c_start, base_grip, False, None))
        if c_end > c_start:
            cuts.append((c_start, c_end, float(patch["grip"]), True, i))
            cursor = c_end
    if cursor < nx - 1:
        cuts.append((cursor, nx - 1, base_grip, False, None))

    zones = []
    for zone_idx, (c_start, c_end, grip, from_patch, patch_idx) in enumerate(cuts):
        columns = c_end - c_start + 1
        sub = raw[:, c_start : c_end + 1]
        lo = float(np.min(sub))
        hi = float(np.max(sub))
        elevation = max(hi - lo, 0.001)
        heights = ((sub - lo) / elevation).astype(np.float32)
        zones.append(
            {
                "name": f"zone{zone_idx}",
                "col_start": c_start,
                "col_end": c_end,
                "columns": columns,
                "x_first": X_START + c_start * CELL,
                "rx": ((columns - 1) * CELL) / 2.0,
                "ry": LANE_HALF,
                "lo": lo,
                "hi": hi,
                "elevation": elevation,
                "heights": heights,
                "grip": grip,
                "from_patch": from_patch,
                "patch_index": patch_idx,
            }
        )
    return zones


def ground_hash(raw: np.ndarray, slabs: list[dict], zones: list[dict]) -> str:
    """FNV-1a 32-bit hash (8 hex chars) matching groundHash() in courseGround.ts."""
    h = 2166136261

    def push_int(val: float) -> None:
        nonlocal h
        n = _js_round(val * 1000.0) & 0xFFFFFFFF
        for s in (0, 8, 16, 24):
            h ^= (n >> s) & 0xFF
            h = (h * 16777619) & 0xFFFFFFFF

    for v in raw.ravel():
        push_int(float(v))
    for s in slabs:
        push_int(s["x0"])
        push_int(s["x1"])
        push_int(s["top"])
        push_int(s["top1"])
    for z in zones:
        push_int(z["grip"])
    return f"{h:08x}"
