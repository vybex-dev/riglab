// Deterministic triage and cause-line builder for course crashes.
//
// Labels every course crash with one of four training-triage kinds (needs_practice,
// cant_see, stretch, beyond_robot) by inspecting only the failing piece and its
// predecessor, and formats one consistent human sentence from the crash facts.
import { COURSE_TRAINED, type Piece } from "./course.ts";
import type { FallReason } from "./fallDetector.ts";

export type TriageKind = "needs_practice" | "cant_see" | "stretch" | "beyond_robot";

export type TriageResult = {
  kind: TriageKind;
  why: string;
};

/** Hard physical thresholds past what the robot's body can do (owner-tunable). */
export const BEYOND_ROBOT = {
  stairs_rise_cm: 12,
  slope_deg: 25,
  rough_cm: 8,
} as const;

const REASON_TEXT_LOCAL: Record<FallReason, string> = {
  head_or_torso_hit: "head or torso hit",
  tilt: "too much tilt",
  too_low: "body too low",
  stuck: "stuck",
};

const fmt = (n: number) => String(Number(n.toFixed(2)));

/** Same piece wording as describeChallenge in crashLog.ts. */
export function piecePhrase(p: Piece): string {
  switch (p.type) {
    case "stairs":
      return `stairs ${p.direction} ${fmt(p.rise_cm)} cm x ${p.steps}`;
    case "slope":
      return `slope ${p.direction} ${fmt(p.slope_deg)} deg`;
    case "mountain":
      return `mountain ${fmt(p.slope_deg)} deg, bumps ${fmt(p.rough_cm)} cm`;
    case "rough":
      return `rough ground ${fmt(p.rough_cm)} cm`;
    default:
      return "flat ground";
  }
}

function checkBeyondRobot(piece: Piece): string | null {
  if (piece.type === "stairs" && piece.rise_cm > BEYOND_ROBOT.stairs_rise_cm) {
    return `Stair rise ${fmt(piece.rise_cm)} cm is above the ${BEYOND_ROBOT.stairs_rise_cm} cm limit.`;
  }
  if ((piece.type === "slope" || piece.type === "mountain") && piece.slope_deg > BEYOND_ROBOT.slope_deg) {
    return `Slope ${fmt(piece.slope_deg)} deg is above the ${BEYOND_ROBOT.slope_deg} deg limit.`;
  }
  if ((piece.type === "rough" || piece.type === "mountain") && piece.rough_cm > BEYOND_ROBOT.rough_cm) {
    return `Bumps ${fmt(piece.rough_cm)} cm are above the ${BEYOND_ROBOT.rough_cm} cm limit.`;
  }
  return null;
}

function checkStretch(piece: Piece): string | null {
  const inRange = (v: number, [lo, hi]: readonly [number, number]) => v >= lo - 1e-9 && v <= hi + 1e-9;
  switch (piece.type) {
    case "stairs":
      if (!inRange(piece.rise_cm, COURSE_TRAINED.rise_cm)) {
        return `Stair rise ${fmt(piece.rise_cm)} cm is outside trained range (${COURSE_TRAINED.rise_cm[0]} to ${COURSE_TRAINED.rise_cm[1]}).`;
      }
      if (!inRange(piece.tread_cm, COURSE_TRAINED.tread_cm)) {
        return `Stair tread ${fmt(piece.tread_cm)} cm is outside trained range (${COURSE_TRAINED.tread_cm[0]} to ${COURSE_TRAINED.tread_cm[1]}).`;
      }
      if (!inRange(piece.steps, COURSE_TRAINED.steps)) {
        return `Stair steps ${piece.steps} is outside trained range (${COURSE_TRAINED.steps[0]} to ${COURSE_TRAINED.steps[1]}).`;
      }
      return null;
    case "slope":
      if (!inRange(piece.slope_deg, COURSE_TRAINED.slope_deg)) {
        return `Slope ${fmt(piece.slope_deg)} deg is outside trained range (${COURSE_TRAINED.slope_deg[0]} to ${COURSE_TRAINED.slope_deg[1]}).`;
      }
      return null;
    case "mountain":
      if (!inRange(piece.slope_deg, COURSE_TRAINED.mountain_slope_deg)) {
        return `Mountain slope ${fmt(piece.slope_deg)} deg is outside trained range (${COURSE_TRAINED.mountain_slope_deg[0]} to ${COURSE_TRAINED.mountain_slope_deg[1]}).`;
      }
      if (!inRange(piece.rough_cm, COURSE_TRAINED.rough_cm)) {
        return `Bumps ${fmt(piece.rough_cm)} cm are outside trained range (${COURSE_TRAINED.rough_cm[0]} to ${COURSE_TRAINED.rough_cm[1]}).`;
      }
      return null;
    case "rough":
      if (!inRange(piece.rough_cm, COURSE_TRAINED.rough_cm)) {
        return `Bumps ${fmt(piece.rough_cm)} cm are outside trained range (${COURSE_TRAINED.rough_cm[0]} to ${COURSE_TRAINED.rough_cm[1]}).`;
      }
      return null;
    default:
      return null;
  }
}

export type TriageInput = {
  failingPiece: Piece;
  previousPiece: Piece | null;
  distanceFromStartM: number;
  onPatch: boolean;
  distanceSincePatchM: number | null;
  design?: boolean;
};

/** Classify a course crash into one of the four fixed triage kinds. */
export function triageCourseCrash(input: TriageInput): TriageResult {
  if (input.design) return { kind: "stretch", why: "Custom design, outside the training range." };
  const twoPieces = input.previousPiece ? [input.failingPiece, input.previousPiece] : [input.failingPiece];

  for (const p of twoPieces) {
    const why = checkBeyondRobot(p);
    if (why) return { kind: "beyond_robot", why };
  }

  const stretchReasons = twoPieces.map(checkStretch).filter((s): s is string => s !== null);
  const nearWet = input.onPatch || (input.distanceSincePatchM !== null && input.distanceSincePatchM <= 1.0);
  if (nearWet && stretchReasons.length === 0) {
    return {
      kind: "cant_see",
      why: input.onPatch
        ? "The robot was on a wet patch, which the height scan cannot see."
        : "The robot just left a wet patch, which the height scan cannot see.",
    };
  }

  if (stretchReasons.length > 0) {
    return { kind: "stretch", why: stretchReasons[0] };
  }

  const transitionNote = input.distanceFromStartM < 0.6 && input.previousPiece ? " near a transition" : "";
  return {
    kind: "needs_practice",
    why: `Known pieces inside the trained range in a new combination${transitionNote}.`,
  };
}

export type CauseLineInput = {
  reason: FallReason;
  xM: number;
  distanceFromStartM: number;
  failingPiece: Piece;
  previousPiece: Piece | null;
  onPatch: boolean;
  gripUnderTorso: number;
  distanceIntoPatchM: number | null;
  distanceSincePatchM: number | null;
};

/** Build the single-sentence cause line using the exact Section 10 template. */
export function buildCauseLine(input: CauseLineInput): string {
  const rawReason = REASON_TEXT_LOCAL[input.reason];
  const reason = rawReason.charAt(0).toUpperCase() + rawReason.slice(1);
  let line = `${reason} ${input.xM.toFixed(1)} m into the course, ${input.distanceFromStartM.toFixed(1)} m into ${piecePhrase(input.failingPiece)}`;

  if (input.onPatch && input.distanceIntoPatchM !== null) {
    line += `, ${input.distanceIntoPatchM.toFixed(1)} m into a wet patch (grip ${fmt(input.gripUnderTorso)})`;
  } else if (!input.onPatch && input.distanceSincePatchM !== null) {
    line += `, ${input.distanceSincePatchM.toFixed(1)} m after a wet patch`;
  }

  if (input.distanceFromStartM < 0.6 && input.previousPiece) {
    line += `, right after ${piecePhrase(input.previousPiece)}`;
  }

  return line + ".";
}
