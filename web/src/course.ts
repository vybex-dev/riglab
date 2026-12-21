// Custom courses: data model, validation, presets, and localStorage persistence.
//
// A Course is a sequence of terrain pieces laid end to end from x = 1.0 m, plus optional
// full-width wet-floor patches. cleanCourse() enforces physical sane limits while allowing
// values outside the policy's trained range (reporting them so the UI and crash reports
// can badge them honestly).
import {
  DEFAULT_CHALLENGE,
  LIMITS,
  MOUNTAIN_HEIGHT_M,
  cleanChallenge,
  type Challenge,
} from "./challenge.ts";

export type Piece =
  | { type: "flat"; length_m: number }
  | { type: "stairs"; direction: "up" | "down"; rise_cm: number; tread_cm: number; steps: number }
  | { type: "slope"; direction: "up" | "down"; run_m: number; slope_deg: number }
  | { type: "mountain"; slope_deg: number; rough_cm: number }
  | { type: "rough"; length_m: number; rough_cm: number };

export type PieceType = Piece["type"];

export type Patch = {
  start_m: number;
  length_m: number;
  grip: number;
  label?: string;
};

/** A free-form box, for scenes the pieces cannot express. x = start, y = centre, z = underside (m). */
export type Block = { x: number; y: number; z: number; length: number; width: number; height: number; tilt_deg: number; avoid: number };
const BLOCK_RANGE: Record<keyof Block, [number, number]> = {
  x: [1, 16], y: [-3, 3], z: [0, 3], length: [0.03, 8], width: [0.03, 6], height: [0.02, 3], tilt_deg: [-30, 30], avoid: [0, 1],
};
export const cleanBlocks = (v: unknown): Block[] =>
  (Array.isArray(v) ? v : []).slice(0, 80).map((raw) =>
    clearStart(Object.fromEntries(Object.entries(BLOCK_RANGE).map(([k, [lo, hi]]) => {
      const n = Number(raw?.[k]);
      return [k, Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : 0))];
    })) as Block));

/** Tilting turns a box about its centre, so keep the whole rotated box out of the start area. */
function clearStart(b: Block): Block {
  const a = (Math.abs(b.tilt_deg) * Math.PI) / 180;
  const reach = (b.length * Math.cos(a) + b.height * Math.sin(a)) / 2;
  const short = 1.2 - (b.x + b.length / 2 - reach);
  return short > 0 ? { ...b, x: b.x + short } : b;
}

export type Course = {
  blocks?: Block[];
  schema: 1;
  name: string;
  speed_mps: number;
  grip: number;
  seed: number;
  note: string;
  pieces: Piece[];
  patches: Patch[];
};

export const COURSE_TRAINED = {
  rise_cm: LIMITS.rise_cm,
  tread_cm: LIMITS.tread_cm,
  steps: LIMITS.steps,
  slope_deg: LIMITS.slope_deg,
  mountain_slope_deg: LIMITS.mountain_slope_deg,
  rough_cm: LIMITS.rough_cm,
  grip: LIMITS.grip,
  speed_mps: LIMITS.speed_mps,
} as const;

export const COURSE_SANE = {
  rise_cm: [1, 15] as readonly [number, number],
  tread_cm: [27, 60] as readonly [number, number],
  steps: [1, 20] as readonly [number, number],
  slope_deg: [0, 30] as readonly [number, number],
  mountain_slope_deg: [3, 30] as readonly [number, number],
  rough_cm: [0, 10] as readonly [number, number],
  run_m: [1, 15] as readonly [number, number],
  flat_length_m: [0.5, 15] as readonly [number, number],
  rough_length_m: [2, 15] as readonly [number, number],
  grip: [0.05, 1.5] as readonly [number, number],
  speed_mps: [0, 1.5] as readonly [number, number],
  stairs_min_span_cm: 32, // a staircase must span more than one 0.3 m grid cell, or the height-field has no sample under it
  max_pieces: 12,
  max_patches: 6,
  // Mountain (up to ~24 m at 3 deg, 6.7 m at 13 deg) and rough ground (default 9 m) are the longest
  // pieces, so 40 m ran out after a handful of them and the next piece was dropped.
  max_course_m: 60,
  patch_min_length_m: 0.3,
  cell_m: 0.3,
  start_pad_m: 1.0,
  finish_pad_m: 3.0,
} as const;

export const DEFAULT_COURSE: Course = {
  schema: 1,
  name: "My course",
  speed_mps: 0.5,
  grip: 1.0,
  seed: 1,
  note: "",
  pieces: [{ type: "flat", length_m: 2.0 }],
  patches: [],
};

const PIECE_TYPES: PieceType[] = ["flat", "stairs", "slope", "mountain", "rough"];
const COURSE_STORAGE_KEY = "riglab.courses.v1";
const MAX_SAVED_COURSES = 50;

const clamp = (v: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, v));
const round1 = (v: number) => Math.round(v * 10) / 10;
const round2 = (v: number) => Math.round(v * 100) / 100;
const snapCell = (v: number) => round1(Math.round(v / COURSE_SANE.cell_m) * COURSE_SANE.cell_m);

/** Default piece values for each piece type. */
export function defaultPiece(type: PieceType): Piece {
  switch (type) {
    case "stairs":
      return { type: "stairs", direction: "up", rise_cm: 5, tread_cm: 35, steps: 6 };
    case "slope":
      return { type: "slope", direction: "up", run_m: 6.0, slope_deg: 8 };
    case "mountain":
      return { type: "mountain", slope_deg: 13, rough_cm: 3 };
    case "rough":
      return { type: "rough", length_m: 9.0, rough_cm: 3 };
    default:
      return { type: "flat", length_m: 2.0 };
  }
}

/** Horizontal length along x of a single piece in metres. */
export function pieceLength(piece: Piece): number {
  switch (piece.type) {
    case "flat":
    case "rough":
      return piece.length_m;
    case "slope":
      return piece.run_m;
    case "stairs":
      return (piece.steps * piece.tread_cm) / 100;
    case "mountain": {
      const rad = (piece.slope_deg * Math.PI) / 180;
      return MOUNTAIN_HEIGHT_M / Math.max(Math.tan(rad), 1e-4) + 1.5;
    }
  }
}

/**
 * Length of the whole course in metres: start pad + every piece + finish pad, rounded UP to the 0.3 m
 * height-field grid. This is the number checked against COURSE_SANE.max_course_m.
 */
export function courseEndM(pieces: readonly Piece[]): number {
  const total = pieces.reduce((sum, p) => sum + pieceLength(p), 0);
  const raw = COURSE_SANE.start_pad_m + total + COURSE_SANE.finish_pad_m;
  return Math.round(Math.ceil((raw - 1e-9) / COURSE_SANE.cell_m) * COURSE_SANE.cell_m * 10) / 10;
}

function cleanNumber(
  rawVal: unknown,
  fallback: number,
  sane: readonly [number, number],
  trained: readonly [number, number] | null,
  label: string,
  unit: string,
  changes: string[],
  outside: string[],
  integer = false,
): number {
  const given = Number(rawVal);
  const valid = rawVal !== undefined && rawVal !== null && rawVal !== "" && Number.isFinite(given);
  const wanted = valid ? (integer ? Math.round(given) : given) : fallback;
  const v = clamp(wanted, sane);
  if (valid && Math.abs(v - wanted) > 1e-9) {
    changes.push(`${label} clamped from ${wanted}${unit} to ${v}${unit}`);
  }
  if (trained && (v < trained[0] - 1e-9 || v > trained[1] + 1e-9)) {
    outside.push(`${label} ${v}${unit} (trained ${trained[0]} to ${trained[1]})`);
  }
  return v;
}

function cleanPiece(
  raw: unknown,
  index: number,
  changes: string[],
  outside: string[],
): Piece {
  const obj = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const rawType = obj.type as PieceType;
  const type: PieceType = PIECE_TYPES.includes(rawType) ? rawType : "flat";
  if (obj.type !== undefined && type !== obj.type) {
    changes.push(`piece ${index + 1} unknown type "${String(obj.type)}", using flat`);
  }
  const tag = `piece ${index + 1}`;
  switch (type) {
    case "flat": {
      const length_m = cleanNumber(obj.length_m, 2.0, COURSE_SANE.flat_length_m, null, `${tag} length`, " m", changes, outside);
      return { type: "flat", length_m };
    }
    case "rough": {
      const length_m = cleanNumber(obj.length_m, 9.0, COURSE_SANE.rough_length_m, null, `${tag} length`, " m", changes, outside);
      const rough_cm = cleanNumber(obj.rough_cm, 3, COURSE_SANE.rough_cm, COURSE_TRAINED.rough_cm, `${tag} rough_cm`, "", changes, outside);
      return { type: "rough", length_m, rough_cm };
    }
    case "slope": {
      const direction = obj.direction === "down" ? "down" : "up";
      const run_m = cleanNumber(obj.run_m, 6.0, COURSE_SANE.run_m, null, `${tag} run`, " m", changes, outside);
      const slope_deg = cleanNumber(obj.slope_deg, 8, COURSE_SANE.slope_deg, COURSE_TRAINED.slope_deg, `${tag} slope_deg`, "", changes, outside);
      return { type: "slope", direction, run_m, slope_deg };
    }
    case "stairs": {
      const direction = obj.direction === "down" ? "down" : "up";
      const rise_cm = cleanNumber(obj.rise_cm, 5, COURSE_SANE.rise_cm, COURSE_TRAINED.rise_cm, `${tag} rise_cm`, "", changes, outside);
      let tread_cm = cleanNumber(obj.tread_cm, 35, COURSE_SANE.tread_cm, COURSE_TRAINED.tread_cm, `${tag} tread_cm`, "", changes, outside);
      const steps = cleanNumber(obj.steps, 6, COURSE_SANE.steps, COURSE_TRAINED.steps, `${tag} steps`, "", changes, outside, true);
      if (steps * tread_cm < COURSE_SANE.stairs_min_span_cm - 1e-9) {
        const wanted = tread_cm;
        tread_cm = Math.min(COURSE_SANE.tread_cm[1], Math.ceil((COURSE_SANE.stairs_min_span_cm / steps) * 10) / 10);
        changes.push(`${tag} tread_cm raised from ${wanted} to ${tread_cm} (a staircase must be at least ${COURSE_SANE.stairs_min_span_cm} cm long)`);
      }
      return { type: "stairs", direction, rise_cm, tread_cm, steps };
    }
    case "mountain": {
      const slope_deg = cleanNumber(
        obj.slope_deg,
        13,
        COURSE_SANE.mountain_slope_deg,
        COURSE_TRAINED.mountain_slope_deg,
        `${tag} slope_deg`,
        "",
        changes,
        outside,
      );
      const rough_cm = cleanNumber(obj.rough_cm, 3, COURSE_SANE.rough_cm, COURSE_TRAINED.rough_cm, `${tag} rough_cm`, "", changes, outside);
      return { type: "mountain", slope_deg, rough_cm };
    }
  }
}

/**
 * Validate and normalize ANY unknown input into a safe Course without throwing.
 * Clamps past sane limits (listed in changes) and flags values outside trained ranges (in outside).
 */
export function cleanCourse(input: unknown): { course: Course; changes: string[]; outside: string[]; limitHit: boolean } {
  const raw = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const changes: string[] = [];
  const outside: string[] = [];
  let limitHit = false; // true when pieces were thrown away because the course got too long or too crowded

  const rawName = typeof raw.name === "string" ? raw.name.slice(0, 60) : "";
  const name = rawName.trim() ? rawName : DEFAULT_COURSE.name;
  const speed_mps = cleanNumber(raw.speed_mps, DEFAULT_COURSE.speed_mps, COURSE_SANE.speed_mps, COURSE_TRAINED.speed_mps, "speed", " m/s", changes, outside);
  const grip = cleanNumber(raw.grip, DEFAULT_COURSE.grip, COURSE_SANE.grip, COURSE_TRAINED.grip, "course grip", "", changes, outside);
  const seedRaw = Number(raw.seed);
  const seed = Number.isFinite(seedRaw) ? Math.max(0, Math.floor(seedRaw)) : DEFAULT_COURSE.seed;
  const note = typeof raw.note === "string" ? raw.note.slice(0, 200) : "";

  const rawPieces = Array.isArray(raw.pieces) ? raw.pieces : [];
  const pieces: Piece[] = [];
  let totalPieceLen = 0;

  for (let i = 0; i < rawPieces.length; i++) {
    if (pieces.length >= COURSE_SANE.max_pieces) {
      changes.push(`dropped ${rawPieces.length - i} piece(s) past max ${COURSE_SANE.max_pieces}`);
      limitHit = true;
      break;
    }
    const pieceOutside: string[] = [];
    const p = cleanPiece(rawPieces[i], pieces.length, changes, pieceOutside);
    const len = pieceLength(p);
    const projectedEnd = COURSE_SANE.start_pad_m + totalPieceLen + len + COURSE_SANE.finish_pad_m;
    const projectedGridEnd = Math.ceil((projectedEnd - 1e-9) / COURSE_SANE.cell_m) * COURSE_SANE.cell_m;
    if (pieces.length > 0 && projectedGridEnd > COURSE_SANE.max_course_m + 1e-9) {
      changes.push(`dropped piece ${i + 1} (${p.type}) past ${COURSE_SANE.max_course_m} m course limit`);
      limitHit = true;
      continue;
    }
    outside.push(...pieceOutside);
    pieces.push(p);
    totalPieceLen += len;
  }

  if (pieces.length === 0) {
    pieces.push(defaultPiece("flat"));
    totalPieceLen = pieceLength(pieces[0]);
    if (Array.isArray(raw.pieces) && raw.pieces.length === 0) {
      changes.push("empty pieces list replaced with 1 flat piece");
    }
  }

  const courseEnd = Math.ceil(
    (COURSE_SANE.start_pad_m + totalPieceLen + COURSE_SANE.finish_pad_m - 1e-9) / COURSE_SANE.cell_m,
  ) * COURSE_SANE.cell_m;

  const rawPatches = Array.isArray(raw.patches) ? raw.patches : [];
  const parsedPatches: { patch: Patch; idx: number }[] = [];

  for (let i = 0; i < rawPatches.length; i++) {
    if (parsedPatches.length >= COURSE_SANE.max_patches) {
      changes.push(`dropped ${rawPatches.length - i} patch(es) past max ${COURSE_SANE.max_patches}`);
      break;
    }
    const obj = (typeof rawPatches[i] === "object" && rawPatches[i] !== null ? rawPatches[i] : {}) as Record<string, unknown>;
    const rawStart = Number.isFinite(Number(obj.start_m)) ? Number(obj.start_m) : 1.0;
    const rawLen = Number.isFinite(Number(obj.length_m)) ? Number(obj.length_m) : 2.4;

    let start = Math.max(0, rawStart);
    if (start !== rawStart) changes.push(`patch ${i + 1} start clamped to ${start} m`);
    const snappedStart = snapCell(start);
    if (Math.abs(snappedStart - start) > 1e-6) {
      changes.push(`patch ${i + 1} start snapped ${round2(start)} -> ${snappedStart} m`);
    }
    start = snappedStart;

    if (start >= round1(courseEnd) - 1e-6) {
      changes.push(`patch ${i + 1} dropped (starts at ${start} m beyond course end ${round1(courseEnd)} m)`);
      continue;
    }

    const wantedLen = Math.max(COURSE_SANE.patch_min_length_m, rawLen);
    if (rawLen < COURSE_SANE.patch_min_length_m) {
      changes.push(`patch ${i + 1} length clamped to ${COURSE_SANE.patch_min_length_m} m`);
    }
    const rawEnd = start + wantedLen;
    let end = Math.min(round1(courseEnd), Math.max(round1(start + COURSE_SANE.patch_min_length_m), snapCell(rawEnd)));
    if (Math.abs(end - rawEnd) > 1e-6) {
      changes.push(`patch ${i + 1} end snapped ${round2(rawEnd)} -> ${end} m`);
    }
    const len = round1(end - start);
    if (len < COURSE_SANE.patch_min_length_m - 1e-6) {
      changes.push(`patch ${i + 1} dropped (shorter than 0.3 m)`);
      continue;
    }

    const patchGrip = cleanNumber(
      obj.grip,
      0.5,
      COURSE_SANE.grip,
      null,
      `patch ${i + 1} grip`,
      "",
      changes,
      outside,
    );
    const patch: Patch = { start_m: start, length_m: len, grip: patchGrip };
    if (typeof obj.label === "string" && obj.label.trim()) patch.label = obj.label.trim().slice(0, 30);
    parsedPatches.push({ patch, idx: i });
  }

  // Sort by start so overlapping patches can be trimmed in order along x.
  parsedPatches.sort((a, b) => a.patch.start_m - b.patch.start_m || a.idx - b.idx);
  const patches: Patch[] = [];
  let prevEnd = 0;

  for (const { patch } of parsedPatches) {
    let start = patch.start_m;
    const end = round1(start + patch.length_m);
    if (start < prevEnd - 1e-6) {
      start = prevEnd;
      if (end - start < COURSE_SANE.patch_min_length_m - 1e-6) {
        changes.push(`patch at ${patch.start_m} m dropped (overlaps previous patch)`);
        continue;
      }
      changes.push(`overlapping patch trimmed to start at ${start} m`);
    }
    const trimmed: Patch = { start_m: start, length_m: round1(end - start), grip: patch.grip };
    if (patch.label) trimmed.label = patch.label;
    if (trimmed.grip < COURSE_TRAINED.grip[0] - 1e-9 || trimmed.grip > COURSE_TRAINED.grip[1] + 1e-9) {
      outside.push(`patch ${patches.length + 1} grip ${trimmed.grip} (trained ${COURSE_TRAINED.grip[0]} to ${COURSE_TRAINED.grip[1]})`);
    }
    patches.push(trimmed);
    prevEnd = end;
  }

  const blocks = cleanBlocks(raw.blocks);
  if (blocks.length) outside.push("custom design (outside the training range)");

  return {
    course: { schema: 1, name, speed_mps, grip, seed, note, pieces, patches, ...(blocks.length ? { blocks } : {}) },
    changes,
    outside,
    limitHit,
  };
}

const fmtNum = (n: number) => String(Number(n.toFixed(2)));

/** Short human description of one piece, matching describeChallenge style. */
export function describePiece(p: Piece): string {
  switch (p.type) {
    case "flat":
      return `flat ${fmtNum(p.length_m)} m`;
    case "stairs":
      return `stairs ${p.direction} ${fmtNum(p.rise_cm)} cm x ${p.steps}`;
    case "slope":
      return `slope ${p.direction} ${fmtNum(p.slope_deg)} deg`;
    case "mountain":
      return `mountain ${fmtNum(p.slope_deg)} deg, bumps ${fmtNum(p.rough_cm)} cm`;
    case "rough":
      return `rough ground ${fmtNum(p.rough_cm)} cm`;
  }
}

/** One-line summary of a course, e.g. "slope up 8 deg, flat 3 m, stairs down 5 cm x 6, wet patch 7.5 to 9.9 m". */
export function describeCourse(course: Course): string {
  if (course.blocks?.length) return "custom design, outside the training range";
  const parts = course.pieces.map(describePiece);
  for (const patch of course.patches) {
    const prefix = patch.label ? `${patch.label} ` : "";
    parts.push(`${prefix}patch ${fmtNum(patch.start_m)} to ${fmtNum(patch.start_m + patch.length_m)} m`);
  }
  return parts.join(", ");
}

/** Convert a single-ground Challenge into a one-piece Course. */
export function challengeToCourse(c: Challenge): Course {
  let piece: Piece;
  switch (c.ground) {
    case "stairs":
      piece = {
        type: "stairs",
        direction: c.direction,
        rise_cm: c.rise_cm,
        tread_cm: c.tread_cm,
        steps: c.steps,
      };
      break;
    case "slope":
      piece = { type: "slope", direction: c.direction, run_m: 6, slope_deg: c.slope_deg };
      break;
    case "mountain":
      piece = { type: "mountain", slope_deg: c.slope_deg, rough_cm: c.rough_cm };
      break;
    case "rough":
      piece = { type: "rough", length_m: 9, rough_cm: c.rough_cm };
      break;
    default:
      piece = { type: "flat", length_m: 9 };
  }
  return cleanCourse({
    schema: 1,
    name: c.note.trim() ? c.note.trim().slice(0, 60) : describePiece(piece),
    speed_mps: c.speed_mps,
    grip: c.grip,
    seed: c.seed,
    note: c.note,
    pieces: [piece],
    patches: [],
  }).course;
}

/** Single-piece Challenge proxy for a failing piece in a course crash (keeps older tools compatible). */
export function proxyChallenge(course: Course, pieceIndex: number, grip: number): Challenge {
  const piece = course.pieces[Math.max(0, Math.min(course.pieces.length - 1, pieceIndex))];
  const base: Record<string, unknown> = {
    ...DEFAULT_CHALLENGE,
    grip,
    speed_mps: course.speed_mps,
    seed: course.seed,
    note: "proxy of a course crash",
  };
  switch (piece.type) {
    case "stairs":
      base.ground = "stairs";
      base.direction = piece.direction;
      base.rise_cm = piece.rise_cm;
      base.tread_cm = piece.tread_cm;
      base.steps = piece.steps;
      break;
    case "slope":
      base.ground = "slope";
      base.direction = piece.direction;
      base.slope_deg = piece.slope_deg;
      break;
    case "mountain":
      base.ground = "mountain";
      base.slope_deg = piece.slope_deg;
      base.rough_cm = piece.rough_cm;
      break;
    case "rough":
      base.ground = "rough";
      base.rough_cm = piece.rough_cm;
      break;
    default:
      base.ground = "flat";
  }
  return cleanChallenge(base, { unclamped: true }).challenge;
}

export const COURSE_PRESETS: Course[] = [
  {
    schema: 1,
    name: "Slope then wet floor",
    speed_mps: 0.5,
    grip: 1.0,
    seed: 1,
    note: "",
    pieces: [
      { type: "slope", direction: "up", run_m: 6, slope_deg: 8 },
      { type: "flat", length_m: 3 },
      { type: "stairs", direction: "down", rise_cm: 5, tread_cm: 35, steps: 6 },
    ],
    patches: [{ start_m: 7.5, length_m: 2.4, grip: 0.5, label: "wet" }],
  },
  {
    schema: 1,
    name: "Mountain then stairs down",
    speed_mps: 0.5,
    grip: 1.0,
    seed: 1,
    note: "",
    pieces: [
      { type: "mountain", slope_deg: 12, rough_cm: 2 },
      { type: "stairs", direction: "down", rise_cm: 5, tread_cm: 35, steps: 6 },
    ],
    patches: [],
  },
  {
    schema: 1,
    name: "Stairs, flat, wet, slope down",
    speed_mps: 0.5,
    grip: 1.0,
    seed: 1,
    note: "",
    pieces: [
      { type: "stairs", direction: "up", rise_cm: 5, tread_cm: 35, steps: 6 },
      { type: "flat", length_m: 3 },
      { type: "slope", direction: "down", run_m: 6, slope_deg: 8 },
    ],
    patches: [{ start_m: 3.3, length_m: 2.4, grip: 0.4 }],
  },
];

let savedCourseMemory: Course[] = [];

/** Load saved courses from localStorage (returns cached copy if storage is unavailable). */
export function loadSavedCourses(): Course[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(COURSE_STORAGE_KEY) ?? "[]");
    if (Array.isArray(parsed)) {
      savedCourseMemory = parsed.map((c) => cleanCourse(c).course).slice(0, MAX_SAVED_COURSES);
    }
  } catch {
    // storage blocked or damaged: keep whatever is in memory
  }
  return savedCourseMemory;
}

/** Save up to 50 courses to localStorage, wrapped in try/catch like crashLog.ts. */
export function saveCourses(list: Course[]): Course[] {
  savedCourseMemory = list.slice(0, MAX_SAVED_COURSES);
  try {
    localStorage.setItem(COURSE_STORAGE_KEY, JSON.stringify(savedCourseMemory));
  } catch {
    // storage blocked or full: keep in memory for this visit
  }
  return savedCourseMemory;
}
