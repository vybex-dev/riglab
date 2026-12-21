// Builds the course_report object (v2 crash report payload) and tracks recent foot slip speed.
//
// Captures ground_hash, trained-range status, progress, failing piece, wet-patch surface state,
// peak foot-ground slip speed in the last 2 s, the 105 height-scan distances, triage, and cause_line.
import type { MainModule, MjData, MjModel } from "@mujoco/mujoco";
import { cleanCourse, type Course, type PieceType } from "./course.ts";
import type { CourseWorld } from "./courseWorld.ts";
import { buildCauseLine, triageCourseCrash, type TriageResult } from "./courseTriage.ts";
import type { Verdict } from "./fallDetector.ts";

export type CourseReport = {
  report_version: 1;
  ground_hash: string;
  range: { inside_trained_range: boolean; outside: string[] };
  progress: { x_m: number; goal_x_m: number; fraction: number; pieces_passed: number };
  piece: {
    index: number;
    type: PieceType;
    distance_from_start_m: number;
    distance_to_end_m: number;
    previous_type: PieceType | null;
  };
  surface: {
    grip_under_torso: number;
    on_patch: boolean;
    patch_index: number | null;
    distance_into_patch_m: number | null;
    distance_since_patch_m: number | null;
  };
  slip_max_mps: number | null;
  scan_at_failure: number[];
  triage: TriageResult;
  cause_line: string;
};

const FOOT_GEOMS = ["foot_L_geom", "foot_R_geom"];

/** Tracks horizontal foot-geom centre speeds while touching world geoms over the last 2 s. */
export class FootSlipTracker {
  private readonly footIds: [number, number];
  private prevPos: [number, number, number, number] = [0, 0, 0, 0];
  private hasPrev = false;
  private samples: { t: number; speed: number }[] = [];

  constructor(mujoco: MainModule, model: MjModel) {
    this.footIds = [
      mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM.value, FOOT_GEOMS[0]),
      mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM.value, FOOT_GEOMS[1]),
    ];
  }

  reset(data: MjData) {
    this.samples = [];
    this.capturePrev(data);
  }

  capturePrev(data: MjData) {
    if (this.footIds[0] < 0 || this.footIds[1] < 0) {
      this.hasPrev = false;
      return;
    }
    this.prevPos = [
      data.geom_xpos[3 * this.footIds[0]],
      data.geom_xpos[3 * this.footIds[0] + 1],
      data.geom_xpos[3 * this.footIds[1]],
      data.geom_xpos[3 * this.footIds[1] + 1],
    ];
    this.hasPrev = true;
  }

  /** Call right after a decision step, passing dt = 0.02 s and current simulated time. */
  recordStep(model: MjModel, data: MjData, time: number, dt: number) {
    if (!this.hasPrev || dt <= 0) return;
    const touching = [false, false];
    for (let i = 0; i < data.ncon; i++) {
      const c = data.contact.get(i);
      if (!c) continue;
      const a = c.geom1;
      const b = c.geom2;
      c.delete?.();
      for (let f = 0; f < 2; f++) {
        if ((a === this.footIds[f] && model.geom_bodyid[b] === 0) || (b === this.footIds[f] && model.geom_bodyid[a] === 0)) {
          touching[f] = true;
        }
      }
    }
    let stepMax: number | null = null;
    for (let f = 0; f < 2; f++) {
      if (!touching[f]) continue;
      const dx = data.geom_xpos[3 * this.footIds[f]] - this.prevPos[2 * f];
      const dy = data.geom_xpos[3 * this.footIds[f] + 1] - this.prevPos[2 * f + 1];
      const v = Math.hypot(dx, dy) / dt;
      if (stepMax === null || v > stepMax) stepMax = v;
    }
    if (stepMax !== null) this.samples.push({ t: time, speed: stepMax });
    while (this.samples.length > 0 && this.samples[0].t < time - 2.0 - 1e-6) {
      this.samples.shift();
    }
  }

  maxInLast2s(endTime: number): number | null {
    const recent = this.samples.filter((s) => s.t >= endTime - 2.0 - 1e-6 && s.t <= endTime + 1e-6);
    if (recent.length === 0) return null;
    let best = 0;
    for (const s of recent) if (s.speed > best) best = s.speed;
    return Number(best.toFixed(2));
  }
}

export type BuildCourseReportInput = {
  course: Course;
  world: CourseWorld;
  verdict: Verdict;
  scan: number[];
  slipMaxMps: number | null;
};

/** Assemble the full course_report object for a course crash. */
export function buildCourseReport(input: BuildCourseReportInput): CourseReport {
  const { course, world, verdict, scan, slipMaxMps } = input;
  const x = verdict.x;
  const { outside } = cleanCourse(course);
  const goalX = world.goalX ?? world.xEnd;
  const fraction = Number(Math.max(0, Math.min(1, x / Math.max(goalX, 1e-6))).toFixed(2));
  const piecesPassed = world.pieces.filter((s) => s.x1 <= x + 1e-9).length;

  const lookedUp = world.pieceAt(x);
  const fallbackSpan =
    x < world.pieces[0].x0 ? world.pieces[0] : world.pieces[world.pieces.length - 1];
  const span = lookedUp ? lookedUp.span : fallbackSpan;
  const distanceFromStart = Number(Math.max(0, x - span.x0).toFixed(2));
  const distanceToEnd = Number(Math.max(0, span.x1 - x).toFixed(2));
  const previousType = span.index > 0 ? world.pieces[span.index - 1].type : null;
  const failingPiece = course.pieces[span.index];
  const previousPiece = span.index > 0 ? course.pieces[span.index - 1] : null;

  const gInfo = world.gripAt(x);
  let distanceIntoPatch: number | null = null;
  let distanceSincePatch: number | null = null;

  if (gInfo.onPatch && gInfo.patch) {
    distanceIntoPatch = Number(Math.max(0, x - gInfo.patch.start_m).toFixed(2));
  } else {
    let lastEnded: number | null = null;
    for (const p of world.patches) {
      const end = p.start_m + p.length_m;
      if (end <= x + 1e-9 && (lastEnded === null || end > lastEnded)) {
        lastEnded = end;
      }
    }
    if (lastEnded !== null) {
      distanceSincePatch = Number(Math.max(0, x - lastEnded).toFixed(2));
    }
  }

  const triage = triageCourseCrash({
    failingPiece,
    previousPiece,
    distanceFromStartM: distanceFromStart,
    onPatch: gInfo.onPatch,
    distanceSincePatchM: distanceSincePatch,
    design: !!course.blocks?.length,
  });

  const causeLine = buildCauseLine({
    reason: verdict.reason,
    xM: x,
    distanceFromStartM: distanceFromStart,
    failingPiece,
    previousPiece,
    onPatch: gInfo.onPatch,
    gripUnderTorso: gInfo.grip,
    distanceIntoPatchM: distanceIntoPatch,
    distanceSincePatchM: distanceSincePatch,
  });

  return {
    report_version: 1,
    ground_hash: world.groundHash,
    range: { inside_trained_range: outside.length === 0, outside },
    progress: {
      x_m: Number(x.toFixed(2)),
      goal_x_m: Number(goalX.toFixed(2)),
      fraction,
      pieces_passed: piecesPassed,
    },
    piece: {
      index: span.index,
      type: span.type,
      distance_from_start_m: distanceFromStart,
      distance_to_end_m: distanceToEnd,
      previous_type: previousType,
    },
    surface: {
      grip_under_torso: gInfo.grip,
      on_patch: gInfo.onPatch,
      patch_index: gInfo.patchIndex,
      distance_into_patch_m: distanceIntoPatch,
      distance_since_patch_m: distanceSincePatch,
    },
    slip_max_mps: slipMaxMps,
    scan_at_failure: scan.map((v) => Math.round(v * 1000) / 1000),
    triage,
    cause_line: causeLine,
  };
}
