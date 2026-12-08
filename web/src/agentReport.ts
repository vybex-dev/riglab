// Auto agent, part 3: turn the finished runs into ONE json file you can train from.
//
// The file has these top-level keys:
//   model          which model was tested (name, size, sha256, input/output sizes)
//   run            how the agent was set up and how long it took
//   summary        pass / fall / timeout / error counts, per ground family and per fall reason
//   limits_found   the hardest value of each slider the model still passed (the boundary search)
//   training_hints the failing cases in the same shape as training/practice_set.json "failed",
//                  the parameter ranges that failed, and a suggested ground mix
//   checks         software checks (model contract, odd inputs, same-input-same-output)
//   results        one line per run, with numbers for each (distance, tilt, height, ...)
//   crashes        every fall as a crash record (schema 1), the SAME format as the Challenge page
//                  export. Import this file on the Challenge page, or run
//                    uv run python tests/build_practice_set.py <this file>
//   error_logs     software errors (a run that threw, NaN physics, a model that returned garbage)
import type { Challenge } from "./challenge.ts";
import { FALL_RULES, type FallReason } from "./fallDetector.ts";
import type { CrashRecord } from "./crashLog.ts";
import type { Category } from "./agentPlan.ts";

export type Outcome = "pass" | "fall" | "timeout" | "error";

export type RunResult = {
  id: string;
  category: Category | "boundary";
  label: string;
  family: string;
  challenge: Challenge;
  shoves: number[];
  speed_changes: { t: number; speed_mps: number }[];
  expect: "finish" | "survive";
  outcome: Outcome;
  reason: FallReason | null;
  detail: string;
  /** Simulated seconds the run lasted. */
  sim_time: number;
  /** Furthest forward point reached (m) and how much of the way to the end of the ground that is (0..1, null on flat). */
  max_distance: number;
  goal_x: number | null;
  progress: number | null;
  finished_at: number | null;
  end: { x: number; y: number; z: number };
  min_upright: number;
  min_height: number;
  /** Root-mean-square of the model's 12 outputs. Near 1 or more = it is pushing its motors to the limit. */
  action_rms: number;
  mean_forward_speed: number;
  decisions: number;
  wall_ms: number;
  crash_id: string | null;
  error_id: string | null;
};

export type ErrorLog = {
  id: string;
  created: string;
  /** Where it went wrong: model_load, model_contract, build_world, compile_model, init_policy, inference,
   *  numeric_instability, physics_reset, wall_timeout, validation, page */
  stage: string;
  message: string;
  stack: string;
  test_id: string | null;
  challenge: Challenge | null;
  sim_time: number | null;
};

export type Check = { id: string; name: string; ok: boolean; detail: string };

export type BoundaryFinding = {
  id: string;
  family: string;
  param: string;
  unit: string;
  harder: "higher" | "lower";
  status: "passes_whole_range" | "fails_everywhere" | "limit_found" | "error";
  /** Hardest value that passed / easiest value that failed (equal to the range ends when there is no limit). */
  passes_up_to: number | null;
  fails_from: number | null;
  runs: number;
  note: string;
};

export type ModelInfo = {
  name: string;
  size_bytes: number;
  sha256: string;
  input_name: string;
  input_size: number;
  output_name: string;
  output_size: number;
  inference_ms: number;
};

export type RunMeta = {
  level: string;
  categories: string[];
  boundary_search: boolean;
  include_frames: boolean;
  started: string;
  finished: string | null;
  wall_seconds: number;
  tests_planned: number;
  stopped_early: boolean;
};

export const familyOf = (c: Challenge): string => (c.ground === "stairs" || c.ground === "slope" ? `${c.ground}_${c.direction}` : c.ground);

const round = (n: number, d = 3) => Number(n.toFixed(d));
const failed = (r: RunResult) => r.outcome === "fall" || r.outcome === "timeout";

// ---------------------------------------------------------------- the numbers
type Tally = { n: number; pass: number; fall: number; timeout: number; error: number; pass_rate: number | null };
const tally = (rs: RunResult[]): Tally => {
  const t = { n: rs.length, pass: 0, fall: 0, timeout: 0, error: 0 };
  for (const r of rs) t[r.outcome]++;
  const ran = t.n - t.error;
  return { ...t, pass_rate: ran ? round(t.pass / ran) : null };
};

const FIELDS_BY_FAMILY: Record<string, (keyof Challenge)[]> = {
  flat: ["speed_mps", "grip"],
  stairs_up: ["rise_cm", "tread_cm", "steps", "grip", "speed_mps"],
  stairs_down: ["rise_cm", "tread_cm", "steps", "grip", "speed_mps"],
  slope_up: ["slope_deg", "grip", "speed_mps"],
  slope_down: ["slope_deg", "grip", "speed_mps"],
  rough: ["rough_cm", "grip", "speed_mps"],
  mountain: ["slope_deg", "rough_cm", "grip", "speed_mps"],
};

export function summarize(results: RunResult[], errors: ErrorLog[]) {
  const families: Record<string, Tally> = {};
  for (const f of Object.keys(FIELDS_BY_FAMILY)) {
    const rs = results.filter((r) => r.family === f);
    if (rs.length) families[f] = tally(rs);
  }
  const categories: Record<string, Tally> = {};
  for (const r of results) (categories[r.category] ??= tally(results.filter((x) => x.category === r.category)));
  const reasons: Record<string, number> = {};
  for (const r of results) if (r.reason) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;

  // Which value of which slider fails most? Only values that failed at least once are listed.
  // Runs that changed speed or got shoved mid-run are left out, so a value means "this value".
  const plain = results.filter((r) => !r.shoves.length && !r.speed_changes.length && r.outcome !== "error");
  const factors: { family: string; field: string; value: number; runs: number; fails: number; fail_rate: number }[] = [];
  for (const [family, fields] of Object.entries(FIELDS_BY_FAMILY)) {
    const rs = plain.filter((r) => r.family === family);
    for (const field of fields) {
      const byValue = new Map<number, { runs: number; fails: number }>();
      for (const r of rs) {
        const v = r.challenge[field] as number;
        const e = byValue.get(v) ?? { runs: 0, fails: 0 };
        e.runs++;
        if (failed(r)) e.fails++;
        byValue.set(v, e);
      }
      if (byValue.size < 2) continue; // a field that never varied says nothing
      for (const [value, e] of byValue) if (e.fails > 0) factors.push({ family, field, value, ...e, fail_rate: round(e.fails / e.runs) });
    }
  }
  factors.sort((a, b) => b.fail_rate - a.fail_rate || b.runs - a.runs);

  const total = tally(results);
  return {
    ...total,
    families,
    categories,
    fall_reasons: reasons,
    worst_values: factors.slice(0, 40),
    software_errors: errors.length,
  };
}

/** Plain-language sentences for the top of the page. */
export function findings(results: RunResult[], limits: BoundaryFinding[], errors: ErrorLog[]): string[] {
  const out: string[] = [];
  const s = summarize(results, errors);
  if (!results.length) return ["No runs finished."];
  out.push(`${s.pass} of ${s.n - s.error} runs passed (${Math.round((s.pass_rate ?? 0) * 100)}%).`);
  const fam = Object.entries(s.families)
    .filter(([, t]) => t.pass_rate !== null && t.pass_rate < 1)
    .sort((a, b) => (a[1].pass_rate ?? 1) - (b[1].pass_rate ?? 1));
  for (const [name, t] of fam.slice(0, 4)) out.push(`${name}: ${t.pass}/${t.n - t.error} passed (${t.fall} falls, ${t.timeout} too slow).`);
  const reasonList = Object.entries(s.fall_reasons).sort((a, b) => b[1] - a[1]);
  if (reasonList.length) out.push(`Most common fall: ${reasonList[0][0]} (${reasonList[0][1]}x).`);
  for (const l of limits) {
    if (l.status === "limit_found") out.push(`${l.id}: passes up to ${l.passes_up_to} ${l.unit}, fails from ${l.fails_from} ${l.unit}.`);
    else if (l.status === "fails_everywhere") out.push(`${l.id}: fails even at the easiest value (${l.passes_up_to ?? "-"} ${l.unit}).`);
  }
  if (s.error) out.push(`${s.error} run(s) hit a software error. See error_logs.`);
  return out;
}

// ---------------------------------------------------------------- training hints
function trainingHints(results: RunResult[]) {
  const bad = results.filter(failed);
  const seen = new Set<string>();
  const practice = [] as { id: string; family: string; challenge: Challenge; reason: string | null; from_crash: string | null; speed_changes: RunResult["speed_changes"]; shoves: number[] }[];
  for (const r of bad) {
    const key = JSON.stringify({ ...r.challenge, note: "" }) + JSON.stringify(r.shoves) + JSON.stringify(r.speed_changes);
    if (seen.has(key)) continue;
    seen.add(key);
    practice.push({
      id: `fail-${String(practice.length).padStart(3, "0")}`,
      family: r.family,
      challenge: r.challenge,
      reason: r.reason ?? "timeout",
      from_crash: r.crash_id,
      speed_changes: r.speed_changes,
      shoves: r.shoves,
    });
  }

  // The parameter range that failed, per family (training only shapes rise, slope and bumps, see practice.py).
  const focus: Record<string, Record<string, [number, number] | number>> = {};
  for (const r of bad) {
    const f = (focus[r.family] ??= { count: 0 });
    f.count = (f.count as number) + 1;
    for (const field of FIELDS_BY_FAMILY[r.family] ?? []) {
      const v = r.challenge[field] as number;
      const cur = f[field] as [number, number] | undefined;
      f[field] = cur ? [Math.min(cur[0], v), Math.max(cur[1], v)] : [v, v];
    }
  }

  // Suggested ground mix: weight each family by how many of its runs failed, never below 5 %.
  const rates: Record<string, number> = {};
  for (const [family] of Object.entries(focus)) {
    const rs = results.filter((r) => r.family === family && r.outcome !== "error");
    rates[family] = rs.length ? rs.filter(failed).length / rs.length : 0;
  }
  const sum = Object.values(rates).reduce((a, b) => a + b, 0);
  const mix: Record<string, number> = {};
  if (sum > 0) {
    const raw = Object.fromEntries(Object.entries(rates).map(([f, r]) => [f, Math.max(0.05, r / sum)]));
    const total = Object.values(raw).reduce((a, b) => a + b, 0);
    for (const [f, v] of Object.entries(raw)) mix[f] = round(v / total);
  }
  return {
    note:
      "practice_challenges use the same fields as training/practice_set.json 'failed'. speed_changes and shoves " +
      "say what else happened during the run. focus_ranges is the min..max of each field among failures.",
    practice_challenges: practice,
    focus_ranges: focus,
    suggested_family_mix: mix,
  };
}

// ---------------------------------------------------------------- the file
export type ReportInput = {
  model: ModelInfo;
  meta: RunMeta;
  results: RunResult[];
  crashes: CrashRecord[];
  errors: ErrorLog[];
  checks: Check[];
  limits: BoundaryFinding[];
  env: { user_agent: string; mujoco: string; ort: string };
};

export function buildReport(i: ReportInput) {
  return {
    schema: 1,
    app: "riglab-agent",
    kind: "agent-report",
    exported: new Date().toISOString(),
    model: i.model,
    run: { ...i.meta, fall_rules: FALL_RULES, ...i.env },
    findings: findings(i.results, i.limits, i.errors),
    summary: summarize(i.results, i.errors),
    limits_found: i.limits,
    training_hints: trainingHints(i.results),
    checks: i.checks,
    results: i.results,
    crashes: i.crashes,
    error_logs: i.errors,
  };
}

/** JSON that is easy to read at the top and compact where it is long: every list item on its own line. */
export function reportText(report: Record<string, unknown>): string {
  const parts = Object.entries(report).map(([k, v]) =>
    Array.isArray(v)
      ? ` ${JSON.stringify(k)}: [${v.length ? "\n" + v.map((x) => "  " + JSON.stringify(x)).join(",\n") + "\n " : ""}]`
      : ` ${JSON.stringify(k)}: ${JSON.stringify(v, null, 1).replace(/\n/g, "\n ")}`,
  );
  return "{\n" + parts.join(",\n") + "\n}\n";
}
