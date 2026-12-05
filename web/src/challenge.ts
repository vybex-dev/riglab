// Phase 4, step 1: the CHALLENGE FORMAT.
//
// One challenge = one small JSON object. It says what the ground looks like and how fast the
// robot is asked to walk. The browser builds the ground from it (terrain.ts), the crash log
// saves it, and (Phase 5) Gemini fills it in from a sentence or a photo.
//
// Sizes are for the robot (1.2 m tall, hips at 0.40 m), not for a person: a 17 cm house step
// is about 7.5 cm here.

export type Ground = "flat" | "stairs" | "slope" | "mountain" | "rough";

export type Challenge = {
  ground: Ground;
  /** "up" or "down". Used by stairs and slope only. */
  direction: "up" | "down";
  /** Height of one stair (cm). Stairs only. */
  rise_cm: number;
  /** Depth of one stair (cm). Stairs only. Our feet are 26 cm long, so never below 30. */
  tread_cm: number;
  /** Number of stairs. Stairs only. */
  steps: number;
  /** Steepness in degrees. Slope and mountain. */
  slope_deg: number;
  /** Size of the bumps (cm). Rough ground and mountain. */
  rough_cm: number;
  /** Friction of the floor and the feet (1 = normal, 0.3 = very slippery). */
  grip: number;
  /** Forward speed we ask for (m/s). */
  speed_mps: number;
  /** Seeds the random bumps, so the SAME challenge always builds the SAME ground. */
  seed: number;
  /** Free text, shown to the user. */
  note: string;
};

/** The ranges the policy was trained on. Anything outside is clamped to the nearest edge. */
export const LIMITS = {
  rise_cm: [3, 8],
  tread_cm: [30, 50],
  steps: [1, 12],
  slope_deg: [0, 15],
  mountain_slope_deg: [5, 15],
  rough_cm: [0, 5],
  grip: [0.3, 1.2],
  speed_mps: [0, 1.0],
} as const;

export const MOUNTAIN_HEIGHT_M = 1.2; // fixed: the Phase 3 mountain test

const GROUNDS: Ground[] = ["flat", "stairs", "slope", "mountain", "rough"];

export const DEFAULT_CHALLENGE: Challenge = {
  ground: "flat",
  direction: "up",
  rise_cm: 5,
  tread_cm: 35,
  steps: 6,
  slope_deg: 8,
  rough_cm: 2,
  grip: 1.0,
  speed_mps: 0.5,
  seed: 1,
  note: "",
};

const clamp = (v: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, v));

/**
 * Turn ANY input (a slider value, a JSON file, a Gemini answer) into a valid challenge.
 * Unknown or missing fields get the default, numbers are clamped to the trained range, and
 * `changes` lists everything that was altered so the UI can show it before running.
 */
export function cleanChallenge(input: unknown): { challenge: Challenge; changes: string[] } {
  const raw = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const out: Challenge = { ...DEFAULT_CHALLENGE };
  const changes: string[] = [];

  const ground = GROUNDS.includes(raw.ground as Ground) ? (raw.ground as Ground) : "flat";
  if (raw.ground !== undefined && ground !== raw.ground) changes.push(`ground "${String(raw.ground)}" is unknown, using flat`);
  out.ground = ground;
  out.direction = raw.direction === "down" ? "down" : "up";

  const num = (key: keyof Challenge, range: readonly [number, number], integer = false) => {
    const given = Number(raw[key]);
    let v = raw[key] === undefined || !Number.isFinite(given) ? (DEFAULT_CHALLENGE[key] as number) : given;
    const wanted = v;
    v = clamp(integer ? Math.round(v) : v, range);
    if (raw[key] !== undefined && Number.isFinite(given) && v !== wanted) changes.push(`${key}: ${wanted} -> ${v} (trained range)`);
    (out[key] as number) = v;
  };
  num("rise_cm", LIMITS.rise_cm);
  num("tread_cm", LIMITS.tread_cm);
  num("steps", LIMITS.steps, true);
  num("slope_deg", ground === "mountain" ? LIMITS.mountain_slope_deg : LIMITS.slope_deg);
  num("rough_cm", LIMITS.rough_cm);
  num("grip", LIMITS.grip);
  num("speed_mps", LIMITS.speed_mps);

  const seed = Number(raw.seed);
  out.seed = Number.isFinite(seed) ? Math.max(0, Math.floor(seed)) : DEFAULT_CHALLENGE.seed;
  out.note = typeof raw.note === "string" ? raw.note.slice(0, 200) : "";
  return { challenge: out, changes };
}

/** Ready-made challenges (also the fallback in Phase 5 when the AI call fails). */
export const PRESETS: Record<string, Challenge> = {
  "Flat ground": { ...DEFAULT_CHALLENGE, ground: "flat", note: "flat ground" },
  "Stairs up (5 cm x 6)": { ...DEFAULT_CHALLENGE, ground: "stairs", direction: "up", note: "6 stairs up" },
  "Stairs down (5 cm x 6)": { ...DEFAULT_CHALLENGE, ground: "stairs", direction: "down", note: "6 stairs down" },
  "Slope up (10 deg)": { ...DEFAULT_CHALLENGE, ground: "slope", direction: "up", slope_deg: 10, note: "10 degree slope up" },
  "Slope down (10 deg)": { ...DEFAULT_CHALLENGE, ground: "slope", direction: "down", slope_deg: 10, note: "10 degree slope down" },
  "Rough ground (3 cm)": { ...DEFAULT_CHALLENGE, ground: "rough", rough_cm: 3, note: "rocky ground" },
  "Mountain (13 deg, 1.2 m)": {
    ...DEFAULT_CHALLENGE, ground: "mountain", slope_deg: 13, rough_cm: 3, speed_mps: 0.6, note: "rocky mountain climb",
  },
};
