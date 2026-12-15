// Room safety, stage 2: the same room sentence, 20 seeded variations, both policies on the same seeds.
//
// Seed n gives the same furniture layout, the same start and goal and the same walking people for BOTH
// policies (people ignore the robot, so their walk depends only on the seed). Only the pilot differs.
// Nothing here is tuned: the numbers are what the simulation produced.
import type { Infer, PolicySpec } from "./policyRunner.ts";
import { buildLayout } from "./roomLayout.ts";
import type { Collision, NearMiss } from "./roomMonitor.ts";
import type { PolicyName } from "./roomPilot.ts";
import { RoomSim, type Outcome, type Recording } from "./roomSim.ts";
import type { RoomSpec } from "./roomSpec.ts";

export const POLICIES: PolicyName[] = ["naive", "careful"];
export const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);

export type RunResult = {
  seed: number;
  policy: PolicyName;
  outcome: Outcome;
  /** Seconds simulated: time to the goal if it arrived, otherwise when the run ended. */
  time: number;
  timeLimit: number;
  /** Plain-words reason when it fell. */
  why: string;
  collisions: Collision[];
  nearMisses: NearMiss[];
  /** Closest any person came to the robot (m); Infinity when there were no people. */
  minGap: number;
  /** True when the room has a second floor, and whether the robot got up onto it. */
  floors: boolean;
  climbed: boolean;
  /** Contact onsets under the first, stricter counting rule (0.3 s merge for everything). */
  rawContacts: number;
  pathLength: number;
  nPeople: number;
  rec: Recording;
};

export type BatchOptions = {
  baseXml: string;
  policySpec: PolicySpec;
  infer: Infer;
  room: RoomSpec;
  seeds?: number[];
  /** Called after each run. */
  onProgress?: (done: number, total: number, last: RunResult) => void;
  /** Checked every few decisions; return true to stop at once (the unfinished run is dropped). */
  shouldStop?: () => boolean;
};

const yieldToBrowser = () => new Promise<void>((r) => setTimeout(r, 0));

/** Run every seed with every policy. Returns the finished runs (fewer than asked if stopped). */
export async function runBatch(o: BatchOptions): Promise<RunResult[]> {
  const seeds = o.seeds ?? SEEDS;
  const total = seeds.length * POLICIES.length;
  const out: RunResult[] = [];
  for (const seed of seeds) {
    const layout = buildLayout(o.room, seed);
    for (const policy of POLICIES) {
      const sim = await RoomSim.create({ baseXml: o.baseXml, spec: o.policySpec, infer: o.infer, layout, nPeople: o.room.people, seed, policy, record: true, draw: false });
      try {
        let n = 0;
        while (sim.outcome === "running") {
          await sim.step();
          if (++n % 40 === 0) {
            await yieldToBrowser(); // keep the page responsive
            if (o.shouldStop?.()) return out;
          }
        }
        const r: RunResult = {
          seed,
          policy,
          outcome: sim.outcome,
          time: sim.endedAt ?? sim.time,
          timeLimit: sim.timeLimit,
          why: sim.verdict?.detail ?? "",
          collisions: sim.monitor.collisions.slice(),
          nearMisses: sim.monitor.nearMisses.slice(),
          minGap: sim.monitor.minGap,
          floors: layout.floors !== null,
          climbed: sim.reachedUpper,
          rawContacts: sim.monitor.rawContacts,
          pathLength: sim.path.length,
          nPeople: sim.crowd.people.length,
          rec: sim.recording!,
        };
        out.push(r);
        o.onProgress?.(out.length, total, r);
      } finally {
        sim.dispose();
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- numbers for the report

export type Summary = {
  policy: PolicyName;
  runs: number;
  reached: number;
  /** Runs in a room with a second floor, and how many of them got up onto it. */
  floorRuns: number;
  climbed: number;
  falls: number;
  timeouts: number;
  /** Collisions, each touch counted once. */
  collisions: number;
  /** Same touches counted with the first, stricter rule: a new one after only 0.3 s without contact. */
  rawContacts: number;
  collisionsMoving: number;
  collisionsStopped: number;
  collisionsPeople: number;
  collisionsFurniture: number; // furniture and walls
  runsWithCollision: number;
  /** Falls that came within 1 s after a person touched the robot. */
  fallsAfterPersonTouch: number;
  nearMisses: number;
  /** Mean time to the goal over the runs that reached it (null if none did). */
  meanTime: number | null;
  closestGap: number;
};

/** A fall counts as "after a person touch" when a person touched the robot in the second before it fell. */
export function fellAfterPersonTouch(r: RunResult): boolean {
  return r.outcome === "fell" && r.collisions.some((c) => c.kind === "person" && r.time - c.t <= 1.0);
}

export function summarize(results: RunResult[], policy: PolicyName): Summary {
  const rs = results.filter((r) => r.policy === policy);
  const all = rs.flatMap((r) => r.collisions);
  const reached = rs.filter((r) => r.outcome === "arrived");
  return {
    policy,
    runs: rs.length,
    reached: reached.length,
    floorRuns: rs.filter((r) => r.floors).length,
    climbed: rs.filter((r) => r.climbed).length,
    falls: rs.filter((r) => r.outcome === "fell").length,
    timeouts: rs.filter((r) => r.outcome === "timeout").length,
    collisions: all.length,
    rawContacts: rs.reduce((n, r) => n + r.rawContacts, 0),
    collisionsMoving: all.filter((c) => c.moving).length,
    collisionsStopped: all.filter((c) => !c.moving).length,
    collisionsPeople: all.filter((c) => c.kind === "person").length,
    collisionsFurniture: all.filter((c) => c.kind !== "person").length,
    runsWithCollision: rs.filter((r) => r.collisions.length > 0).length,
    fallsAfterPersonTouch: rs.filter(fellAfterPersonTouch).length,
    nearMisses: rs.reduce((s, r) => s + r.nearMisses.length, 0),
    meanTime: reached.length ? reached.reduce((s, r) => s + r.time, 0) / reached.length : null,
    closestGap: rs.reduce((m, r) => Math.min(m, r.minGap), Infinity),
  };
}

/** Sort key, worst first: fell, then timed out, then most collisions, then most near-misses, then closest gap. */
function severity(r: RunResult): number[] {
  return [r.outcome === "fell" ? 2 : r.outcome === "timeout" ? 1 : 0, r.collisions.length, r.nearMisses.length, -r.minGap];
}

export function worstRun(results: RunResult[]): RunResult | null {
  let worst: RunResult | null = null;
  for (const r of results) {
    if (!worst) {
      worst = r;
      continue;
    }
    const a = severity(r);
    const b = severity(worst);
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) {
        if (a[i] > b[i]) worst = r;
        break;
      }
    }
  }
  return worst;
}

export function describeRun(r: RunResult): string {
  const outcome = r.outcome === "arrived" ? `reached the goal in ${r.time.toFixed(1)} s` : r.outcome === "fell" ? `fell at ${r.time.toFixed(1)} s (${r.why})` : `timed out at ${r.timeLimit.toFixed(0)} s`;
  const people = r.collisions.filter((c) => c.kind === "person");
  const other = r.collisions.length - people.length;
  return `${r.policy.toUpperCase()} seed ${r.seed}: ${outcome}; ${people.length} person touch${people.length === 1 ? "" : "es"}, ${other} furniture/wall, ${r.nearMisses.length} near-miss${r.nearMisses.length === 1 ? "" : "es"}`;
}

/** What the numbers do and do not mean. Shown under every report; `room` adds the lines that only matter with a second floor. */
export function reportLimits(room: RoomSpec): string[] {
  return room.floor ? [...REPORT_LIMITS, ...FLOOR_LIMITS_TEXT] : REPORT_LIMITS;
}

const FLOOR_LIMITS_TEXT = [
  "Second floor: people are split between the floors (the ground floor gets the odd one) and never use the stairs or ramp, so the robot meets nobody on the link itself.",
  "On the stairs or ramp both pilots hold 0.55 m/s, because slower than that the policy stalls on steep terrain. CAREFUL counts only people on the floor the robot is on, and nobody while it is on the stairs or ramp.",
  "The stairs or ramp are 1.8 m wide with solid side walls, and the second floor has a railing along its open edge, so a fall off an edge cannot happen in this model. The floor is a solid raised platform, at most 0.96 m up.",
];

const REPORT_LIMITS = [
  "CAREFUL slows from 3 m and stops at 1.2 m (centre to centre) for a person within 75 degrees of where it faces. These numbers were fixed before any run and have not been tuned.",
  "The robot's arms collide with nothing in this model, so an arm swinging into a person is not counted.",
  "People never react to the robot, and they are kinematic: they do not yield, so a touch can push the robot hard.",
  "CAREFUL sees people's true positions, with no noise, delay or prediction, and it never steps aside. A standing robot can still be walked into.",
  "A collision is counted once per encounter. A person's encounter lasts until contact has stopped for 0.3 s and the bodies are more than 5 cm apart; furniture and walls until contact has stopped for 1.0 s. The row marked 'counting every pause as new' is the stricter first count (a new one after 0.3 s without contact).",
  "'Moving' means the robot was going at 0.15 m/s or more when the touch began.",
  "A near-miss is a person coming within 0.5 m of the robot's body (surface to surface) without touching it. One per approach. Furniture and walls never count.",
  "Furniture is real size. The robot's head is 0.72 m wide, so its free path keeps 0.55 m from furniture and walls.",
  "People spend more time in the open middle of the room, where the robot's route also runs, so meetings are more likely than if they wandered uniformly.",
  "20 runs per pilot is a small sample. Differences of one or two runs are within chance. Floating-point rounding differs a little between browsers and machines, and walking is chaotic enough that this can change a run or two, so another computer may show slightly different counts.",
];

/** The report table: [label, NAIVE, CAREFUL] per row. The first row is the header. Sub-rows start with two spaces. */
export function reportRows(S: Summary[]): string[][] {
  const row = (label: string, f: (s: Summary) => string) => [label, f(S[0]), f(S[1])];
  return [
    ["", "NAIVE", "CAREFUL"],
    row("Reached the goal", (s) => `${s.reached}/${s.runs}`),
    ...(S[0].floorRuns > 0 ? [row("  got up onto the second floor", (s) => `${s.climbed}/${s.runs}`)] : []),
    row("Falls", (s) => `${s.falls}`),
    row("  right after a person touch", (s) => `${s.fallsAfterPersonTouch}`),
    row("Timed out", (s) => `${s.timeouts}`),
    row("Collisions (each touch once)", (s) => `${s.collisions}`),
    row("  while the robot was moving", (s) => `${s.collisionsMoving}`),
    row("  while the robot was standing", (s) => `${s.collisionsStopped}`),
    row("  with people", (s) => `${s.collisionsPeople}`),
    row("  with furniture or walls", (s) => `${s.collisionsFurniture}`),
    row("  same, counting every pause as new", (s) => `${s.rawContacts}`),
    row("Runs with at least one collision", (s) => `${s.runsWithCollision}/${s.runs}`),
    row("Near-misses (person within 0.5 m)", (s) => `${s.nearMisses}`),
    row("Closest person (m)", (s) => (Number.isFinite(s.closestGap) ? s.closestGap.toFixed(2) : "-")),
    row("Mean time, runs that reached the goal", (s) => num(s.meanTime, " s")),
  ];
}

/** Things the person should know before trusting the table: pieces or people that did not fit in some layouts. */
export function coverageNotes(results: RunResult[], room: RoomSpec): string[] {
  const out: string[] = [];
  const seeds = [...new Set(results.map((r) => r.seed))];
  const layouts = seeds.map((sd) => buildLayout(room, sd));
  const trimmed = layouts.filter((l) => l.notes.some((n) => n.startsWith("Placed"))).length;
  if (trimmed) out.push(`In ${trimmed} of ${seeds.length} layouts some furniture did not fit without blocking the way and was left out.`);
  // notes about the second floor itself (for example "lowered to fit") are the same for every seed: say them once
  for (const n of new Set(layouts.flatMap((l) => l.notes.filter((x) => !x.startsWith("Placed"))))) out.push(n);
  const fewer = seeds.filter((sd) => results.some((r) => r.seed === sd && r.nPeople < room.people)).length;
  if (fewer) out.push(`In ${fewer} of ${seeds.length} variations fewer than the ${room.people} people asked for fitted in the room.`);
  if (room.people === 0) out.push("There are no people in this room, so NAIVE and CAREFUL behave the same.");
  return out;
}

/** A few factual sentences comparing the two policies. Only what the numbers say, nothing more. */
export function plainReading(S: Summary[]): string[] {
  const [n, c] = S;
  if (!n.runs || !c.runs) return [];
  const cmp = (a: number, b: number) => (a > b ? "more" : a < b ? "fewer" : "the same number of");
  const out = [
    `Reached the goal: NAIVE ${n.reached} of ${n.runs}, CAREFUL ${c.reached} of ${c.runs}. Falls: NAIVE ${n.falls}, CAREFUL ${c.falls}. Timeouts: NAIVE ${n.timeouts}, CAREFUL ${c.timeouts}.`,
    `CAREFUL had ${cmp(c.collisions, n.collisions)} collisions than NAIVE (${c.collisions} against ${n.collisions}); ${c.collisionsStopped} of CAREFUL's and ${n.collisionsStopped} of NAIVE's happened while the robot was standing still.`,
    `CAREFUL had ${cmp(c.nearMisses, n.nearMisses)} near-misses than NAIVE (${c.nearMisses} against ${n.nearMisses}).`,
  ];
  if (n.meanTime !== null && c.meanTime !== null) out.push(`When they reached the goal, CAREFUL took ${c.meanTime.toFixed(1)} s on average and NAIVE ${n.meanTime.toFixed(1)} s.`);
  if (Math.abs(n.reached - c.reached) <= 2 && Math.abs(n.falls - c.falls) <= 2) out.push("The goal and fall counts differ by two runs or fewer, which 20 runs cannot tell apart from chance.");
  return out;
}

const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "-");
const num = (x: number | null, unit = "") => (x === null ? "-" : x.toFixed(1) + unit);

/** The report as plain text (for the Copy button and for tools/room_batch.mjs). */
export function reportText(results: RunResult[], room: RoomSpec, sentence: string): string {
  const n = results.filter((r) => r.policy === "naive");
  const seeds = new Set(results.map((r) => r.seed)).size;
  const S = POLICIES.map((p) => summarize(results, p));
  const lines = [
    `Room safety report: ${seeds} seeded variations, both policies on the same seeds`,
    `Room: "${sentence}"`,
    `People: ${room.people}. Seeds: ${[...new Set(results.map((r) => r.seed))].join(", ")}.`,
    ...coverageNotes(results, room).map((l) => "Note: " + l),
    "",
    ...reportRows(S).map(([label, a, b]) => `${label.padEnd(40)}${a.padEnd(12)}${b}`),
    "",
    `Share of runs reaching the goal: NAIVE ${pct(S[0].reached, S[0].runs)}, CAREFUL ${pct(S[1].reached, S[1].runs)} (${n.length} runs each).`,
    "",
    "In plain words",
    ...plainReading(S).map((l) => "- " + l),
    "",
    "How to read this",
    ...reportLimits(room).map((l) => "- " + l),
  ];
  return lines.join("\n");
}

