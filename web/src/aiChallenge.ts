// Phase 5, steps 3 and 4: turn the Worker's answer into a challenge the robot can run.
//
// Gemini reports sizes as people know them (a house step: 17 cm). The robot is 1.2 m tall with hips
// at 0.40 m, so a house step is about 7.5 cm for it. The scaling is done HERE, in plain arithmetic,
// not by the AI. After scaling, every value is clamped to the trained range by cleanChallenge, and
// the list of what was scaled or clamped is returned so the page can show it before running.
import { cleanChallenge, type Challenge } from "./challenge.ts";

/** What the Worker sends back (null = the input did not say). */
export type AiAnswer = {
  ground: Challenge["ground"] | null;
  direction: "up" | "down" | null;
  rise_cm: number | null;
  tread_cm: number | null;
  steps: number | null;
  slope_deg: number | null;
  rough_cm: number | null;
  grip: number | null;
  speed_mps: number | null;
  size_basis: "person" | "robot" | null;
  note: string | null;
};

/** 17 cm house step -> 7.5 cm for the robot (the Plan's example). Heights and bump sizes scale; angles, counts and stair depth do not (the foot size is fixed). */
export const ROBOT_SCALE = 7.5 / 17;

export type AiResult =
  | { ok: true; challenge: Challenge; changes: string[]; scaled: boolean }
  | { ok: false; reason: string };

export function challengeFromAnswer(answer: Partial<AiAnswer> | null | undefined, opts?: { unclamped?: boolean }): AiResult {
  if (!answer || typeof answer !== "object") return { ok: false, reason: "The AI gave no answer." };
  if (!answer.ground) return { ok: false, reason: "I could not tell what ground this is. Describe it again or pick a preset." };

  const toRobot = answer.size_basis !== "robot"; // unknown sizes are assumed to be real-world sizes
  const k = toRobot ? ROBOT_SCALE : 1;
  const changes: string[] = [];
  const scale = (name: string, v: number | null | undefined) => {
    if (typeof v !== "number" || !Number.isFinite(v)) return undefined; // missing -> default
    const out = Math.round(v * k * 10) / 10;
    if (toRobot && out !== v) changes.push(`${name}: ${v} cm for a person \u2192 ${out} cm at robot scale`);
    return out;
  };

  const raw: Record<string, unknown> = {
    ground: answer.ground,
    direction: answer.direction ?? undefined,
    rise_cm: scale("stair height", answer.rise_cm),
    tread_cm: answer.tread_cm ?? undefined, // not scaled: the robot's foot is a fixed 26 cm, so a tread must stay at least 30 cm
    steps: answer.steps ?? undefined,
    slope_deg: answer.slope_deg ?? undefined, // an angle is the same for everyone
    rough_cm: scale("bumps", answer.rough_cm),
    grip: answer.grip ?? undefined,
    speed_mps: answer.speed_mps ?? undefined,
    note: typeof answer.note === "string" ? answer.note : "",
  };
  const { challenge, changes: clamped } = cleanChallenge(raw, opts);
  return { ok: true, challenge, changes: [...changes, ...clamped], scaled: toRobot };
}

/** Ready-made challenges to offer when the AI call fails or the answer cannot be used. */
export { PRESETS as FALLBACK_PRESETS } from "./challenge.ts";
