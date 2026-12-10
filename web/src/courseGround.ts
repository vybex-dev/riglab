// Pure geometry for custom courses (no MuJoCo import, so Node tests can run it directly).
//
// Computes piece spans, the 0.3 m height-field grid, stair box slabs, friction zones cut
// along patch edges, and the deterministic FNV-1a groundHash shared with Python.
import { MOUNTAIN_HEIGHT_M } from "./challenge.ts";
import { cleanCourse, pieceLength, type Course, type Patch, type Piece, type PieceType } from "./course.ts";

export const START_PAD = 1.0;
export const CELL = 0.3;
export const LANE_HALF = 3.0;
export const X_START = -1.5;
export const FINISH_PAD = 3.0;
export const GOAL_BEYOND = 1.0;
export const BUMP_STEP = 0.01;
export const MOUNTAIN_PLATEAU = 1.5;
export const NY = 21;

export type CourseSpan = {
  index: number;
  type: PieceType;
  x0: number;
  x1: number;
  z0: number;
  z1: number;
  piece: Piece;
};

export type CourseLayout = {
  spans: CourseSpan[];
  patches: Patch[];
  goalX: number;
  xEnd: number;
  nx: number;
  ny: number;
};

export type CourseSlab = {
  name: string;
  pieceIndex: number;
  step: number;
  x0: number;
  x1: number;
  /** Surface height at x0. */
  top: number;
  /** Surface height at x1. Equal to `top` for stair treads; differs for tilted ledges. */
  top1: number;
  grip: number;
  fromPatch: boolean;
  /** "step" = a stair tread. "ledge" = a filler wedge that closes the height-field gap at a stair end. */
  kind: "step" | "ledge";
};

export type CourseZone = {
  name: string;
  colStart: number;
  colEnd: number;
  columns: number;
  xFirst: number;
  rx: number;
  ry: number;
  lo: number;
  hi: number;
  elevation: number;
  heights: Float32Array;
  grip: number;
  fromPatch: boolean;
  patchIndex: number | null;
};

export type PieceLookup = {
  index: number;
  type: PieceType;
  span: CourseSpan;
  distanceFromStart: number;
  distanceToEnd: number;
  previousType: PieceType | null;
};

export type GripLookup = {
  grip: number;
  onPatch: boolean;
  patchIndex: number | null;
  patch: Patch | null;
};

/** Small seeded random numbers (mulberry32), matching terrain.ts line by line. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Compute piece spans, goalX, xEnd and grid dimensions for a cleaned course. */
export function layoutCourse(course: Course): CourseLayout {
  let x = START_PAD;
  let z = 0;
  const spans: CourseSpan[] = [];

  for (let index = 0; index < course.pieces.length; index++) {
    const piece = course.pieces[index];
    const len = pieceLength(piece);
    let dz = 0;
    if (piece.type === "slope") {
      const tan = Math.tan((piece.slope_deg * Math.PI) / 180);
      dz = (piece.direction === "up" ? 1 : -1) * piece.run_m * tan;
    } else if (piece.type === "stairs") {
      const rise = (piece.steps * piece.rise_cm) / 100;
      dz = (piece.direction === "up" ? 1 : -1) * rise;
    } else if (piece.type === "mountain") {
      dz = MOUNTAIN_HEIGHT_M;
    }
    const x0 = x;
    const x1 = x + len;
    const z0 = z;
    const z1 = z + dz;
    spans.push({ index, type: piece.type, x0, x1, z0, z1, piece });
    x = x1;
    z = z1;
  }

  const goalX = Math.round((x + GOAL_BEYOND) * 10000) / 10000;
  const endPad = x + FINISH_PAD;
  const xEnd = Math.round(Math.ceil((endPad - 1e-9) / CELL) * CELL * 10) / 10;
  const nx = Math.round((xEnd - X_START) / CELL) + 1;

  return {
    spans,
    patches: course.patches.map((p) => ({ ...p })),
    goalX,
    xEnd,
    nx,
    ny: NY,
  };
}

/** Find the grip and patch state at world x. */
export function gripAtLayout(course: Course, layout: CourseLayout, x: number): GripLookup {
  for (let i = 0; i < layout.patches.length; i++) {
    const patch = layout.patches[i];
    if (x >= patch.start_m - 1e-9 && x < patch.start_m + patch.length_m - 1e-9) {
      return { grip: patch.grip, onPatch: true, patchIndex: i, patch };
    }
  }
  return { grip: course.grip, onPatch: false, patchIndex: null, patch: null };
}

/** Find which piece owns world x (null on start pad or finish pad). */
export function pieceAtLayout(layout: CourseLayout, x: number): PieceLookup | null {
  const { spans } = layout;
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    const isLast = i === spans.length - 1;
    const inSpan = x >= s.x0 - 1e-9 && (isLast ? x <= s.x1 + 1e-9 : x < s.x1 - 1e-9);
    if (inSpan) {
      return {
        index: i,
        type: s.type,
        span: s,
        distanceFromStart: Math.max(0, x - s.x0),
        distanceToEnd: Math.max(0, s.x1 - x),
        previousType: i > 0 ? spans[i - 1].type : null,
      };
    }
  }
  return null;
}

/**
 * Compute the ny * nx height grid (stored as raw[iy * nx + ix]).
 * Walks ix ascending (outer) and iy ascending (inner) so RNG draws match Python exactly.
 */
export function courseHeights(course: Course, layout = layoutCourse(course)): Float64Array {
  const { spans, nx, ny } = layout;
  const raw = new Float64Array(nx * ny);
  const random = seededRandom(course.seed);
  const lastSpan = spans[spans.length - 1];

  const drawBump = (roughCm: number) => {
    const levels = Math.max(1, Math.round(roughCm / 100 / BUMP_STEP));
    return (Math.floor(random() * (2 * levels + 1)) - levels) * BUMP_STEP;
  };

  for (let ix = 0; ix < nx; ix++) {
    const x = X_START + ix * CELL;
    let owner: CourseSpan | null = null;
    for (let i = 0; i < spans.length; i++) {
      const s = spans[i];
      const isLast = i === spans.length - 1;
      if (x >= s.x0 - 1e-9 && (isLast ? x <= s.x1 + 1e-9 : x < s.x1 - 1e-9)) {
        owner = s;
        break;
      }
    }

    // The last grid sample in front of a stairs-DOWN piece is lowered to the staircase's bottom, so the
    // steep ramp the height-field draws there sits entirely under the entry ledge (see courseSlabs).
    // Left alone, that ramp would poke above the first treads of a short staircase.
    let preStairsLow: number | null = null;
    if (!owner || owner.piece.type !== "stairs") {
      for (const sp of spans) {
        if (sp.piece.type === "stairs" && sp.piece.direction === "down" && x < sp.x0 - 1e-9 && x >= sp.x0 - CELL - 1e-9) {
          preStairsLow = Math.min(sp.z0, sp.z1);
        }
      }
    }

    for (let iy = 0; iy < ny; iy++) {
      let h = 0;
      if (preStairsLow !== null) {
        h = preStairsLow;
      } else if (!owner) {
        h = x < spans[0].x0 - 1e-9 ? 0 : lastSpan.z1;
      } else {
        const p = owner.piece;
        switch (p.type) {
          case "flat":
            h = owner.z0;
            break;
          case "slope": {
            const frac = (x - owner.x0) / Math.max(owner.x1 - owner.x0, 1e-9);
            h = owner.z0 + (owner.z1 - owner.z0) * frac;
            break;
          }
          case "stairs":
            h = Math.min(owner.z0, owner.z1);
            break;
          case "mountain": {
            const run = owner.x1 - owner.x0 - MOUNTAIN_PLATEAU;
            const frac = Math.min(1, Math.max(0, (x - owner.x0) / Math.max(run, 1e-9)));
            const base = owner.z0 + MOUNTAIN_HEIGHT_M * frac;
            const lipX = owner.x0 + run;
            const onClimb = x >= owner.x0 + 0.2 - 1e-9 && x <= lipX - 0.2 + 1e-9;
            const bump = p.rough_cm > 0 && onClimb ? drawBump(p.rough_cm) : 0;
            const value = base + bump;
            h = x > lipX - 0.2 + 1e-9 ? Math.max(value, owner.z0 + MOUNTAIN_HEIGHT_M) : value;
            break;
          }
          case "rough": {
            const bump = p.rough_cm > 0 ? drawBump(p.rough_cm) : 0;
            h = owner.z0 + bump;
            break;
          }
        }
      }
      raw[iy * nx + ix] = h;
    }
  }
  return raw;
}

/** Ideal ground height (no bumps) at world x, whichever piece (or pad) owns it. */
function surfaceBaseAt(spans: CourseSpan[], x: number): number {
  if (x < spans[0].x0) return 0;
  for (const sp of spans) if (x < sp.x1) return baseSurface(sp, x, sp.z0);
  return spans[spans.length - 1].z1;
}

/** Ideal ground height (no bumps) of a piece at world x. `null` = the flat pads at either end. */
function baseSurface(span: CourseSpan | null, x: number, padZ: number): number {
  if (!span) return padZ;
  if (span.piece.type === "stairs") return span.z1;
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  if (span.piece.type === "slope") {
    return span.z0 + (span.z1 - span.z0) * clamp01((x - span.x0) / Math.max(span.x1 - span.x0, 1e-9));
  }
  if (span.piece.type === "mountain") {
    const run = span.x1 - span.x0 - MOUNTAIN_PLATEAU;
    return span.z0 + MOUNTAIN_HEIGHT_M * clamp01((x - span.x0) / Math.max(run, 1e-9));
  }
  return span.z0; // flat and rough: level at the piece's start height
}

/**
 * Build the solid boxes of a course: one box per stair tread, plus "ledge" wedges that close
 * the gaps the height-field leaves at the ends of a staircase.
 *
 * WHY LEDGES EXIST. The height-field only has a sample every CELL = 0.3 m and MuJoCo joins samples
 * with straight lines. Under a staircase we store its LOW end (the treads are boxes standing on
 * top). A staircase that starts or ends at a different height than its neighbour therefore turns the
 * one cell next to it into a steep ramp, and that ramp is cut out of the neighbour's flat ground:
 *   - stairs DOWN: the pad in front of the first step is eaten away (a pit up to 0.3 m wide),
 *   - stairs UP:   a pit opens right after the top step.
 * The robot's foot lands in that pit and it falls. A ledge is a box whose top surface follows the
 * neighbour's real surface across exactly that cell, so the ramp is buried underneath it.
 */
export function courseSlabs(course: Course, layout = layoutCourse(course)): CourseSlab[] {
  const slabs: CourseSlab[] = [];
  const { spans } = layout;
  for (const span of spans) {
    if (span.piece.type !== "stairs") continue;
    const p = span.piece;
    const tread = p.tread_cm / 100;
    const rise = p.rise_cm / 100;
    const sign = p.direction === "up" ? 1 : -1;
    for (let i = 1; i <= p.steps; i++) {
      const x0 = span.x0 + (i - 1) * tread;
      const x1 = span.x0 + i * tread;
      const top = span.z0 + sign * i * rise;
      const cx = (x0 + x1) / 2;
      const g = gripAtLayout(course, layout, cx);
      slabs.push({
        name: `p${span.index}_step${i}`,
        pieceIndex: span.index,
        step: i,
        x0,
        x1,
        top,
        top1: top,
        grip: g.grip,
        fromPatch: g.onPatch,
        kind: "step",
      });
    }

    const prev = span.index > 0 ? spans[span.index - 1] : null;
    const next = span.index < spans.length - 1 ? spans[span.index + 1] : null;
    const isLast = span.index === spans.length - 1;
    const addLedge = (tag: string, x0: number, x1: number, top: number, top1: number) => {
      if (x1 - x0 < 1e-4) return;
      const g = gripAtLayout(course, layout, (x0 + x1) / 2);
      slabs.push({
        name: `p${span.index}_${tag}`,
        pieceIndex: span.index,
        step: 0,
        x0,
        x1,
        top,
        top1,
        grip: g.grip,
        fromPatch: g.onPatch,
        kind: "ledge",
      });
    };

    // Entry ledge: stairs DOWN. The last grid sample before x0 is lowered (see courseHeights), so the ramp
    // runs from the sample before that one down to it. The ledge starts there and covers the whole ramp.
    if (p.direction === "down" && prev?.type !== "stairs") {
      const ixA = Math.ceil((span.x0 - X_START) / CELL - 1e-9) - 1; // the lowered sample
      const xRamp = X_START + (ixA - 1) * CELL; // where the ramp starts
      if (ixA >= 1 && xRamp < span.x0 - 1e-6) {
        addLedge("in", xRamp, span.x0, surfaceBaseAt(spans, xRamp), span.z0);
      }
    }

    // Exit ledge: stairs UP, from x1 to the first grid sample that belongs to the next piece.
    if (p.direction === "up" && next?.type !== "stairs") {
      const ixD = isLast
        ? Math.floor((span.x1 - X_START) / CELL + 1e-9) + 1 // the last piece owns the sample at x1 itself
        : Math.ceil((span.x1 - X_START) / CELL - 1e-9);
      const xD = X_START + ixD * CELL;
      if (xD > span.x1 + 1e-6) {
        addLedge("out", span.x1, xD, span.z1, next ? surfaceBaseAt(spans, xD) : span.z1);
      }
    }
  }
  return slabs;
}

/**
 * Box geometry for a slab, in MuJoCo terms. Stair treads are plain upright boxes. A ledge whose
 * two ends differ in height is a thick box tilted about y so its TOP face runs from (x0, top) to
 * (x1, top1). `quat` is [w, x, y, z], or null when the box is not rotated.
 */
export function slabBox(s: CourseSlab, safetyZ: number) {
  const dx = s.x1 - s.x0;
  const dz = s.top1 - s.top;
  if (Math.abs(dz) < 1e-9) {
    return { cx: (s.x0 + s.x1) / 2, cz: (s.top + safetyZ) / 2, hx: dx / 2, hz: (s.top - safetyZ) / 2, quat: null as number[] | null };
  }
  const len = Math.hypot(dx, dz);
  const theta = Math.atan2(dz, dx);
  const thick = Math.max(s.top, s.top1) - safetyZ;
  const xm = (s.x0 + s.x1) / 2;
  const zm = (s.top + s.top1) / 2;
  const beta = -theta; // rotation about +y that lifts the +x end
  return {
    cx: xm + (Math.sin(theta) * thick) / 2,
    cz: zm - (Math.cos(theta) * thick) / 2,
    hx: len / 2,
    hz: thick / 2,
    quat: [Math.cos(beta / 2), 0, Math.sin(beta / 2), 0] as number[] | null,
  };
}

/** Minimum height across the grid and all stair tops, used to lower the safety-net floor. */
export function courseMinHeight(raw: Float64Array, slabs: CourseSlab[]): number {
  let min = Infinity;
  for (let i = 0; i < raw.length; i++) min = Math.min(min, raw[i]);
  for (const s of slabs) min = Math.min(min, s.top, s.top1);
  return Number.isFinite(min) ? min : 0;
}

/** Cut the height-field grid into friction zones along snapped patch edges. */
export function courseZones(
  course: Course,
  layout = layoutCourse(course),
  raw = courseHeights(course, layout),
): CourseZone[] {
  const { nx, ny } = layout;
  const cuts: { colStart: number; colEnd: number; grip: number; fromPatch: boolean; patchIndex: number | null }[] = [];
  let cursor = 0;

  for (let i = 0; i < layout.patches.length; i++) {
    const patch = layout.patches[i];
    const cStart = Math.max(0, Math.min(nx - 1, Math.round((patch.start_m - X_START) / CELL)));
    const cEnd = Math.max(cStart + 1, Math.min(nx - 1, Math.round((patch.start_m + patch.length_m - X_START) / CELL)));
    if (cStart > cursor) {
      cuts.push({ colStart: cursor, colEnd: cStart, grip: course.grip, fromPatch: false, patchIndex: null });
    }
    if (cEnd > cStart) {
      cuts.push({ colStart: cStart, colEnd: cEnd, grip: patch.grip, fromPatch: true, patchIndex: i });
      cursor = cEnd;
    }
  }
  if (cursor < nx - 1) {
    cuts.push({ colStart: cursor, colEnd: nx - 1, grip: course.grip, fromPatch: false, patchIndex: null });
  }

  return cuts.map((cut, zoneIdx) => {
    const columns = cut.colEnd - cut.colStart + 1;
    let lo = Infinity;
    let hi = -Infinity;
    for (let iy = 0; iy < ny; iy++) {
      for (let c = 0; c < columns; c++) {
        const v = raw[iy * nx + (cut.colStart + c)];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    const elevation = Math.max(hi - lo, 0.001);
    const heights = new Float32Array(ny * columns);
    for (let iy = 0; iy < ny; iy++) {
      for (let c = 0; c < columns; c++) {
        const v = raw[iy * nx + (cut.colStart + c)];
        heights[iy * columns + c] = (v - lo) / elevation;
      }
    }
    return {
      name: `zone${zoneIdx}`,
      colStart: cut.colStart,
      colEnd: cut.colEnd,
      columns,
      xFirst: X_START + cut.colStart * CELL,
      rx: ((columns - 1) * CELL) / 2,
      ry: LANE_HALF,
      lo,
      hi,
      elevation,
      heights,
      grip: cut.grip,
      fromPatch: cut.fromPatch,
      patchIndex: cut.patchIndex,
    };
  });
}

/** FNV-1a 32-bit hash (8 hex chars) over heights, stair boxes and ledges (x0, x1, top, top1), and zone grips (in mm / milligrip). */
export function groundHash(raw: Float64Array, slabs: CourseSlab[], zones: CourseZone[]): string {
  let h = 2166136261 >>> 0;
  const pushInt = (val: number) => {
    const n = Math.round(val * 1000) | 0;
    for (let s = 0; s < 32; s += 8) {
      h ^= (n >>> s) & 0xff;
      h = Math.imul(h, 16777619) >>> 0;
    }
  };
  for (let i = 0; i < raw.length; i++) pushInt(raw[i]);
  for (const s of slabs) {
    pushInt(s.x0);
    pushInt(s.x1);
    pushInt(s.top);
    pushInt(s.top1);
  }
  for (const z of zones) pushInt(z.grip);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** Convenience bundle: clean a course and compute all pure-geometry outputs at once. */
export function buildCourseGeometry(input: unknown) {
  const cleaned = cleanCourse(input);
  const layout = layoutCourse(cleaned.course);
  const raw = courseHeights(cleaned.course, layout);
  const slabs = courseSlabs(cleaned.course, layout);
  const zones = courseZones(cleaned.course, layout, raw);
  const minHeight = courseMinHeight(raw, slabs);
  const hash = groundHash(raw, slabs, zones);
  return { ...cleaned, layout, raw, slabs, zones, minHeight, groundHash: hash };
}
