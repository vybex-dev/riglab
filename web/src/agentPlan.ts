// Auto agent, part 1: the TEST PLAN.
//
// The Challenge page makes you drag a bar, press Run, look, and repeat. The agent does that for you:
// this file lists every challenge it will run, built from the SAME rules the Challenge page uses
// (challenge.ts: grounds, LIMITS, cleanChallenge), so "every condition the software defines" is
// covered by construction. If you add a ground type or widen a LIMIT later, the plan follows.
//
// Three levels, so you can trade time for thoroughness:
//   quick     ~30 runs    the corners of every ground. A smoke test (about 40 s).
//   standard  ~250 runs   a grid of every ground and parameter, plus shoves and speed changes (about 4 min).
//   full      ~670 runs   a dense grid, more seeds, more shoves (about 12 min).
// After the grid, the agent also runs a BOUNDARY SEARCH (see BOUNDARIES): it bisects one difficulty
// slider at a time to find the hardest value your model still passes.
import { DEFAULT_CHALLENGE, cleanChallenge, type Challenge } from "./challenge.ts";
import { describeChallenge } from "./crashLog.ts";

export type Level = "quick" | "standard" | "full";
export type Category = "flat" | "stairs" | "slope" | "rough" | "mountain" | "shoves" | "speed";

export const CATEGORIES: { id: Category; label: string; hint: string }[] = [
  { id: "flat", label: "Flat ground", hint: "speeds x grip" },
  { id: "stairs", label: "Stairs up / down", hint: "rise, tread, count, grip" },
  { id: "slope", label: "Slopes up / down", hint: "angle x grip" },
  { id: "rough", label: "Rough ground", hint: "bump size x seeds x grip" },
  { id: "mountain", label: "Mountain", hint: "angle x bumps x seeds x grip" },
  { id: "shoves", label: "Shoves", hint: "pushes while walking" },
  { id: "speed", label: "Speed changes", hint: "sweeps and mid-run changes" },
];

export type SpeedChange = { t: number; speed_mps: number };

export type TestCase = {
  id: string;
  category: Category;
  label: string;
  challenge: Challenge;
  /** Simulated seconds at which a shove starts (same rule as the Challenge page: 120 N for 0.1 s). */
  shoves: number[];
  /** Changes of the asked speed during the run. */
  speedChanges: SpeedChange[];
  /** Simulated seconds to run. 0 = work it out from the ground (used by "finish" tests). */
  maxSeconds: number;
  /** finish = must reach the end of the ground. survive = must stay up for maxSeconds. */
  expect: "finish" | "survive";
};

const SURVIVE_FLAT_S = 12; // a bit over the 10 s "stuck" window, so a stalled robot is caught
const SURVIVE_STAND_S = 8;
const SURVIVE_STRESS_S = 12;

const make = (p: Partial<Challenge>): Challenge => cleanChallenge({ ...DEFAULT_CHALLENGE, ...p }).challenge;

/** One line a person can read: ground, grip, speed, and the seed when bumps are involved. */
export function labelOf(c: Challenge): string {
  const seed = c.ground === "rough" || c.ground === "mountain" ? ` | seed ${c.seed}` : "";
  const extra = c.ground === "stairs" ? ` tread ${c.tread_cm}` : "";
  return `${describeChallenge(c)}${extra} | grip ${c.grip} | ${c.speed_mps} m/s${seed}`;
}

let counter = 0;
function walkCase(category: Category, c: Challenge): TestCase {
  counter++;
  const challenge = { ...c, note: "" };
  challenge.note = `agent ${category} #${counter}`;
  const stand = challenge.speed_mps < 0.2;
  const flat = challenge.ground === "flat";
  return {
    id: `${category}-${String(counter).padStart(4, "0")}`,
    category,
    label: labelOf(challenge),
    challenge,
    shoves: [],
    speedChanges: [],
    maxSeconds: stand ? SURVIVE_STAND_S : flat ? SURVIVE_FLAT_S : 0,
    expect: stand || flat ? "survive" : "finish",
  };
}

function stressCase(category: Category, c: Challenge, tag: string, shoves: number[], speedChanges: SpeedChange[]): TestCase {
  counter++;
  const challenge = { ...c, note: `agent ${tag} #${counter}` };
  const extra = (shoves.length ? ` | shoves at ${shoves.join(", ")} s` : "") +
    (speedChanges.length ? ` | speed ${[c.speed_mps, ...speedChanges.map((s) => s.speed_mps)].join(" > ")}` : "");
  return {
    id: `${category}-${String(counter).padStart(4, "0")}`,
    category,
    label: labelOf(challenge) + extra,
    challenge,
    shoves,
    speedChanges,
    maxSeconds: SURVIVE_STRESS_S,
    expect: "survive",
  };
}

// ---------------------------------------------------------------- the value lists of each level
type Grid = {
  flatSpeed: number[]; flatGrip: number[];
  stairRise: number[]; stairTread: number[]; stairSteps: number[]; stairGrip: number[];
  slopeDeg: number[]; slopeGrip: number[];
  roughCm: number[]; roughSeeds: number[]; roughGrip: number[];
  mountDeg: number[]; mountCm: number[]; mountSeeds: number[]; mountGrip: number[];
  shoveSchedules: number[][];
  speedSweep: number[];
  speedSchedules: { name: string; start: number; changes: SpeedChange[] }[];
  /** how many of STRESS_BASES the shove and speed-change tests use */
  stressBases: number;
};

const SCHEDULE_UP = { name: "ramp up", start: 0.2, changes: [{ t: 3, speed_mps: 0.5 }, { t: 6, speed_mps: 1.0 }] };
const SCHEDULE_STOP_GO = { name: "stop and go", start: 0.5, changes: [{ t: 3, speed_mps: 0 }, { t: 6, speed_mps: 0.5 }] };
const SCHEDULE_SUDDEN = { name: "sudden stop", start: 1.0, changes: [{ t: 2, speed_mps: 0 }, { t: 4, speed_mps: 1.0 }] };

const GRIDS: Record<Level, Grid> = {
  quick: {
    flatSpeed: [0, 0.5, 1.0], flatGrip: [0.3, 1.0],
    stairRise: [3, 5, 8], stairTread: [35], stairSteps: [6], stairGrip: [1.0],
    slopeDeg: [5, 10, 15], slopeGrip: [1.0],
    roughCm: [1, 3, 5], roughSeeds: [1], roughGrip: [1.0],
    mountDeg: [5, 10, 15], mountCm: [3], mountSeeds: [1], mountGrip: [1.0],
    shoveSchedules: [[3]],
    speedSweep: [],
    speedSchedules: [SCHEDULE_UP],
    stressBases: 2,
  },
  standard: {
    flatSpeed: [0, 0.25, 0.5, 0.75, 1.0], flatGrip: [0.3, 0.6, 1.0, 1.2],
    stairRise: [3, 5, 8], stairTread: [30, 40, 50], stairSteps: [2, 6, 12], stairGrip: [0.3, 1.0],
    slopeDeg: [0, 5, 10, 15], slopeGrip: [0.3, 0.6, 1.0, 1.2],
    roughCm: [0, 1, 2, 3, 4, 5], roughSeeds: [1, 2], roughGrip: [0.5, 1.0],
    mountDeg: [5, 8, 11, 13, 15], mountCm: [0, 3, 5], mountSeeds: [1], mountGrip: [0.6, 1.0],
    shoveSchedules: [[3], [2, 4, 6]],
    speedSweep: [0.3, 0.8, 1.0],
    speedSchedules: [SCHEDULE_UP, SCHEDULE_STOP_GO],
    stressBases: 7,
  },
  full: {
    flatSpeed: [0, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9, 1.0], flatGrip: [0.3, 0.45, 0.6, 0.8, 1.0, 1.2],
    stairRise: [3, 4.5, 6, 8], stairTread: [30, 40, 50], stairSteps: [1, 4, 8, 12], stairGrip: [0.3, 0.65, 1.0],
    slopeDeg: [0, 2.5, 5, 7.5, 10, 12.5, 15], slopeGrip: [0.3, 0.5, 0.7, 1.0, 1.2],
    roughCm: [0, 1, 2, 3, 4, 5], roughSeeds: [1, 2, 3, 4], roughGrip: [0.4, 1.0],
    mountDeg: [5, 7, 9, 11, 13, 15], mountCm: [0, 1, 2, 3, 4, 5], mountSeeds: [1, 2], mountGrip: [0.6, 1.0],
    shoveSchedules: [[3], [2, 4, 6], [1.5, 3, 4.5, 6, 7.5]],
    speedSweep: [0.2, 0.3, 0.4, 0.6, 0.8, 1.0],
    speedSchedules: [SCHEDULE_UP, SCHEDULE_STOP_GO, SCHEDULE_SUDDEN],
    stressBases: 7,
  },
};

/** The grounds the shove and speed-change tests are run on (one of each family). */
const STRESS_BASES: Challenge[] = [
  make({ ground: "flat" }),
  make({ ground: "stairs", direction: "up" }),
  make({ ground: "stairs", direction: "down" }),
  make({ ground: "slope", direction: "up", slope_deg: 10 }),
  make({ ground: "slope", direction: "down", slope_deg: 10 }),
  make({ ground: "rough", rough_cm: 3 }),
  make({ ground: "mountain", slope_deg: 13, rough_cm: 3, speed_mps: 0.6 }),
];

/** Build the list of challenges for a level, limited to the categories the person left ticked. */
export function buildPlan(level: Level, categories: Category[]): TestCase[] {
  counter = 0;
  const g = GRIDS[level];
  const on = new Set(categories);
  const plan: TestCase[] = [];

  if (on.has("flat"))
    for (const speed of g.flatSpeed) for (const grip of g.flatGrip) plan.push(walkCase("flat", make({ ground: "flat", speed_mps: speed, grip })));

  if (on.has("stairs"))
    for (const direction of ["up", "down"] as const)
      for (const rise of g.stairRise) for (const tread of g.stairTread) for (const steps of g.stairSteps) for (const grip of g.stairGrip)
        plan.push(walkCase("stairs", make({ ground: "stairs", direction, rise_cm: rise, tread_cm: tread, steps, grip })));

  if (on.has("slope"))
    for (const direction of ["up", "down"] as const)
      for (const deg of g.slopeDeg) for (const grip of g.slopeGrip)
        plan.push(walkCase("slope", make({ ground: "slope", direction, slope_deg: deg, grip })));

  if (on.has("rough"))
    for (const cm of g.roughCm) for (const seed of g.roughSeeds) for (const grip of g.roughGrip)
      plan.push(walkCase("rough", make({ ground: "rough", rough_cm: cm, seed, grip })));

  if (on.has("mountain"))
    for (const deg of g.mountDeg) for (const cm of g.mountCm) for (const seed of g.mountSeeds) for (const grip of g.mountGrip)
      plan.push(walkCase("mountain", make({ ground: "mountain", slope_deg: deg, rough_cm: cm, seed, grip, speed_mps: 0.6 })));

  const bases = STRESS_BASES.slice(0, g.stressBases);
  if (on.has("shoves"))
    for (const base of bases) for (const schedule of g.shoveSchedules) plan.push(stressCase("shoves", base, "shove", schedule, []));
  if (on.has("shoves") && level === "full")
    for (const base of [STRESS_BASES[0], STRESS_BASES[3]]) plan.push(stressCase("shoves", { ...base, grip: 0.3 }, "shove slippery", [2, 4, 6], []));

  if (on.has("speed")) {
    for (const speed of g.speedSweep)
      for (const base of [STRESS_BASES[1], STRESS_BASES[4], STRESS_BASES[5]])
        plan.push(walkCase("speed", { ...base, speed_mps: speed }));
    for (const base of bases) for (const s of g.speedSchedules) plan.push(stressCase("speed", { ...base, speed_mps: s.start }, `speed ${s.name}`, [], s.changes));
  }
  return plan;
}

// ---------------------------------------------------------------- software checks
/** Strange inputs that a slider, a JSON file or the AI could produce. The agent feeds each one through
 *  cleanChallenge, checks the result is inside the trained limits, and compiles the ground in MuJoCo. */
export const VALIDATION_INPUTS: { name: string; input: unknown }[] = [
  { name: "null", input: null },
  { name: "empty object", input: {} },
  { name: "array instead of object", input: [] },
  { name: "text instead of object", input: "stairs" },
  { name: "unknown ground", input: { ground: "ice" } },
  { name: "NaN numbers", input: { ground: "stairs", rise_cm: NaN, steps: NaN, tread_cm: NaN } },
  { name: "numbers as text", input: { ground: "slope", slope_deg: "abc", grip: "x" } },
  { name: "slope far too steep", input: { ground: "slope", slope_deg: 90 } },
  { name: "negative stairs", input: { ground: "stairs", rise_cm: -5, steps: -3, tread_cm: 0 } },
  { name: "huge stairs", input: { ground: "stairs", steps: 1e9, rise_cm: 1e9, tread_cm: 1e9 } },
  { name: "infinite speed and grip", input: { speed_mps: Infinity, grip: -Infinity } },
  { name: "mountain with no slope", input: { ground: "mountain", slope_deg: 0, rough_cm: 99 } },
  { name: "fractional step count", input: { ground: "stairs", steps: 6.7 } },
  { name: "negative seed", input: { ground: "rough", seed: -42, rough_cm: 5 } },
  { name: "very long note", input: { note: "x".repeat(5000) } },
];

// ---------------------------------------------------------------- boundary search
export type Boundary = {
  id: string;
  family: string;
  /** The challenge field the agent turns up. */
  param: "rise_cm" | "slope_deg" | "rough_cm" | "grip" | "speed_mps" | "steps";
  base: Partial<Challenge>;
  /** The easy end (should pass) and the hard end (may fail), in the field's own units. */
  easy: number;
  hard: number;
  unit: string;
  /** The wording for "harder": a bigger number, or a smaller one (grip). */
  harder: "higher" | "lower";
};

export const BOUNDARIES: Boundary[] = [
  { id: "stairs_up/rise", family: "stairs_up", param: "rise_cm", base: { ground: "stairs", direction: "up" }, easy: 3, hard: 8, unit: "cm", harder: "higher" },
  { id: "stairs_down/rise", family: "stairs_down", param: "rise_cm", base: { ground: "stairs", direction: "down" }, easy: 3, hard: 8, unit: "cm", harder: "higher" },
  { id: "slope_up/angle", family: "slope_up", param: "slope_deg", base: { ground: "slope", direction: "up" }, easy: 0, hard: 15, unit: "deg", harder: "higher" },
  { id: "slope_down/angle", family: "slope_down", param: "slope_deg", base: { ground: "slope", direction: "down" }, easy: 0, hard: 15, unit: "deg", harder: "higher" },
  { id: "mountain/angle", family: "mountain", param: "slope_deg", base: { ground: "mountain", rough_cm: 3, speed_mps: 0.6 }, easy: 5, hard: 15, unit: "deg", harder: "higher" },
  { id: "rough/bumps", family: "rough", param: "rough_cm", base: { ground: "rough" }, easy: 0, hard: 5, unit: "cm", harder: "higher" },
  { id: "flat/grip", family: "flat", param: "grip", base: { ground: "flat" }, easy: 1.2, hard: 0.3, unit: "grip", harder: "lower" },
  { id: "stairs_up/grip", family: "stairs_up", param: "grip", base: { ground: "stairs", direction: "up" }, easy: 1.2, hard: 0.3, unit: "grip", harder: "lower" },
  { id: "slope_down/grip", family: "slope_down", param: "grip", base: { ground: "slope", direction: "down", slope_deg: 10 }, easy: 1.2, hard: 0.3, unit: "grip", harder: "lower" },
  { id: "flat/speed", family: "flat", param: "speed_mps", base: { ground: "flat" }, easy: 0.3, hard: 1.0, unit: "m/s", harder: "higher" },
  { id: "stairs_up/speed", family: "stairs_up", param: "speed_mps", base: { ground: "stairs", direction: "up" }, easy: 0.3, hard: 1.0, unit: "m/s", harder: "higher" },
  { id: "stairs_up/count", family: "stairs_up", param: "steps", base: { ground: "stairs", direction: "up", rise_cm: 6 }, easy: 1, hard: 12, unit: "stairs", harder: "higher" },
];

/** How many bisection steps between the two ends. 5 narrows a range to 1/32 of its width. */
export const BISECT_STEPS: Record<Level, number> = { quick: 3, standard: 5, full: 6 };

export function boundaryChallenge(b: Boundary, value: number): Challenge {
  const c = make({ ...b.base, [b.param]: value });
  return { ...c, note: `agent boundary ${b.id} = ${value}` };
}

export function planSize(level: Level, categories: Category[]): number {
  return buildPlan(level, categories).length;
}
