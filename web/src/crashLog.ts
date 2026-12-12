// Phase 4, step 4: the crash log.
//
// One record per failure. It holds everything needed to look at the failure again and to build a
// practice set from it later (Phase 4 step 5):
//   policy version, the full challenge (with its seed), the shoves and speed changes that
//   happened, the reason, time and position, and the last 2 seconds of movement.
//
// Records live on the viewer's device (localStorage) and leave it as one JSON file.
import { cleanChallenge, type Challenge } from "./challenge.ts";
import { cleanCourse, describeCourse, type Course } from "./course.ts";
import type { CourseReport } from "./courseReport.ts";
import type { FallReason } from "./fallDetector.ts";

export type Frame = { t: number; q: number[] }; // q = the robot's pose: x y z, quaternion, 12 joint angles
export type CrashRecord = {
  schema: 1;
  id: string;
  created: string; // ISO date
  policy: { id: string; label: string; file: string };
  /** The challenge as it was at the START of the run (speed_mps = the speed it started with). */
  challenge: Challenge;
  /** Changes of the asked speed during the run, in seconds of simulated time. */
  speed_changes: { t: number; speed_mps: number }[];
  shoves: { t: number; force_n: number }[];
  reason: FallReason;
  detail: string;
  time: number; // seconds since the run started
  position: { x: number; y: number; z: number };
  /** The last 2 seconds before the failure, one frame per decision (50 per second). */
  last2s: Frame[];
  /** Full course definition (present only for crashes on a custom course). */
  course?: Course;
  /** Structured diagnostic facts for course crashes (present only with course). */
  course_report?: CourseReport;
};

const KEY = "riglab.crashes.v1";
const MAX_RECORDS = 100;
const REASONS: FallReason[] = ["head_or_torso_hit", "tilt", "too_low", "stuck"];

export const REASON_TEXT: Record<FallReason, string> = {
  head_or_torso_hit: "head or torso hit",
  tilt: "too much tilt",
  too_low: "body too low",
  stuck: "stuck",
};

let memory: CrashRecord[] = [];

/** Read the saved records (an empty list if the browser blocks storage). */
export function loadCrashes(): CrashRecord[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    memory = Array.isArray(parsed)
      ? parsed.map(check).filter((r): r is CrashRecord => r !== null)
      : [];
  } catch {
    // storage blocked or damaged: keep whatever is in memory
  }
  return memory;
}

/** Save the list. If the browser says it is full, the oldest records are dropped until it fits. */
export function saveCrashes(list: CrashRecord[]): CrashRecord[] {
  memory = list.slice(0, MAX_RECORDS);
  let keep = memory.length;
  for (;;) {
    try {
      localStorage.setItem(KEY, JSON.stringify(memory.slice(0, keep)));
      memory = memory.slice(0, keep);
      break;
    } catch {
      if (keep === 0) break; // storage unusable: the records stay in memory for this visit
      keep = Math.floor(keep * 0.8);
    }
  }
  return memory;
}

/** A short human description of a challenge, for lists. */
export function describeChallenge(c: Challenge): string {
  switch (c.ground) {
    case "stairs":
      return `stairs ${c.direction} ${c.rise_cm} cm x ${c.steps}`;
    case "slope":
      return `slope ${c.direction} ${c.slope_deg} deg`;
    case "mountain":
      return `mountain ${c.slope_deg} deg, bumps ${c.rough_cm} cm`;
    case "rough":
      return `rough ground ${c.rough_cm} cm`;
    default:
      return "flat ground";
  }
}

/** A short human description of a crash record's ground (course or single challenge). */
export function describeRecord(r: CrashRecord): string {
  return r.course ? describeCourse(r.course) : describeChallenge(r.challenge);
}

export function describeCrash(r: CrashRecord): string {
  return `${describeRecord(r)} | ${REASON_TEXT[r.reason]} at ${r.time.toFixed(1)} s | ${r.policy.id}`;
}

function isValidCourseInput(c: unknown): boolean {
  if (typeof c !== "object" || c === null || Array.isArray(c)) return false;
  const obj = c as Record<string, unknown>;
  return obj.schema === 1 && Array.isArray(obj.pieces) && obj.pieces.length > 0;
}

/** Make sure something read from storage or from a file really is a crash record. */
function check(x: unknown): CrashRecord | null {
  const r = x as Partial<CrashRecord> | null;
  if (
    !r ||
    r.schema !== 1 ||
    typeof r.id !== "string" ||
    !REASONS.includes(r.reason as FallReason)
  )
    return null;
  if (
    !r.policy ||
    typeof r.policy.id !== "string" ||
    typeof r.policy.file !== "string"
  )
    return null;
  if (
    typeof r.time !== "number" ||
    !r.position ||
    !Array.isArray(r.last2s) ||
    !Array.isArray(r.shoves) ||
    !Array.isArray(r.speed_changes)
  )
    return null;
  if (
    !r.last2s.every((f) => f && typeof f.t === "number" && Array.isArray(f.q))
  )
    return null;
  const out: CrashRecord = {
    ...(r as CrashRecord),
    challenge: cleanChallenge(r.challenge).challenge,
  };
  if (isValidCourseInput(r.course)) {
    out.course = cleanCourse(r.course).course;
  } else {
    delete out.course;
  }
  if (
    typeof r.course_report === "object" &&
    r.course_report !== null &&
    !Array.isArray(r.course_report)
  ) {
    out.course_report = r.course_report;
  } else {
    delete out.course_report;
  }
  return out;
}

/** Validate a list of records that came from storage (the same check the saved log and imports use). */
export function reviveCrashes(items: unknown): CrashRecord[] {
  return Array.isArray(items)
    ? items.map(check).filter((r): r is CrashRecord => r !== null)
    : [];
}

export function exportText(list: CrashRecord[]): string {
  return JSON.stringify(
    {
      schema: 1,
      app: "riglab-web",
      exported: new Date().toISOString(),
      crashes: list,
    },
    null,
    1,
  );
}

/** Read an exported file. Returns the valid records and how many entries were skipped. */
export function parseImport(text: string): {
  records: CrashRecord[];
  skipped: number;
} {
  const doc = JSON.parse(text) as { crashes?: unknown[] } | unknown[];
  const items = Array.isArray(doc)
    ? doc
    : Array.isArray(doc.crashes)
      ? doc.crashes
      : [];
  const records = items.map(check).filter((r): r is CrashRecord => r !== null);
  return { records, skipped: items.length - records.length };
}

export function downloadText(filename: string, text: string) {
  const url = URL.createObjectURL(
    new Blob([text], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
