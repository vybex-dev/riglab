// Single-run MuJoCo simulation, software checks (validation & determinism), and boundary bisection for Auto agent.
import { PhysicsBody, resetMujocoModule } from "./physicsBody.ts";
import { PolicyRunner, type Infer, type PolicySpec } from "./policyRunner.ts";
import { DEFAULT_CHALLENGE, LIMITS, cleanChallenge, type Challenge } from "./challenge.ts";
import { buildWorld } from "./terrain.ts";
import { FallDetector, type Verdict } from "./fallDetector.ts";
import type { CrashRecord, Frame } from "./crashLog.ts";
import {
  VALIDATION_INPUTS,
  boundaryChallenge,
  type Boundary,
  type TestCase,
} from "./agentPlan.ts";
import {
  familyOf,
  type BoundaryFinding,
  type Check,
  type ErrorLog,
  type ModelInfo,
  type RunResult,
} from "./agentReport.ts";
import { AgentError } from "./agentModel.ts";
import type { AgentStage } from "./agentStage.ts";

export const SHOVE_DECISIONS = 5;
export const SHOVE_FORCE_N = 120;
const TRACE_SECONDS = 2;
const WALL_LIMIT_MS = 120_000;
const RECYCLE_EVERY = 1;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const yieldUi = () =>
  new Promise<void>((r) => {
    const c = new MessageChannel();
    c.port1.onmessage = () => r();
    c.port2.postMessage(0);
  });
export const round = (n: number, d = 4) => Number(n.toFixed(d));
export const stamp = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

const autoSeconds = (goalX: number, speed: number) =>
  Math.min(70, 6 + (2 * goalX) / Math.max(speed, 0.2));

export type Simulated = {
  result: RunResult;
  crash: CrashRecord | null;
  error: ErrorLog | null;
};

export type ExecutorDeps = {
  baseXml: string;
  spec: PolicySpec;
  stage: AgentStage;
  infer: Infer;
  getPolicyId: () => string;
  getModelInfo: () => ModelInfo | null;
  isStopRequested: () => boolean;
  isPaused: () => boolean;
  isPreviewOn: () => boolean;
  getPreviewRate: () => number;
  wantFrames: () => boolean;
  setLive: (v: { body: PhysicsBody; runner: PolicyRunner } | null) => void;
  setCurrentTestId: (id: string | null) => void;
  setStatus: (text: string, cls?: string) => void;
  setTimeLabel: (text: string) => void;
  logError: (e: Omit<ErrorLog, "id" | "created">) => ErrorLog;
  record: (sim: Simulated) => void;
  pushCheck: (c: Check) => void;
  getPace: () => { sim: number; wall: number };
  setPace: (sim: number, wall: number) => void;
};

let bodiesBuilt = 0;
export async function buildBody(
  xml: string,
  prepare: Parameters<typeof PhysicsBody.fromXml>[1],
): Promise<PhysicsBody> {
  if (++bodiesBuilt % RECYCLE_EVERY === 0) resetMujocoModule();
  try {
    return await PhysicsBody.fromXml(xml, prepare);
  } catch (e) {
    if (!/allocate|memory|abort|out of bounds/i.test(String((e as Error)?.message ?? e)))
      throw e;
    resetMujocoModule();
    return await PhysicsBody.fromXml(xml, prepare);
  }
}

export async function simulateTestCase(tc: TestCase, deps: ExecutorDeps): Promise<Simulated> {
  const wall0 = performance.now();
  const challenge = tc.challenge;
  const initialSpeed = challenge.speed_mps;
  let body: PhysicsBody | null = null;
  let where = "build_world";
  deps.setCurrentTestId(tc.id);

  const result: RunResult = {
    id: tc.id,
    category: tc.category,
    label: tc.label,
    family: familyOf(challenge),
    challenge,
    shoves: [],
    speed_changes: [],
    expect: tc.expect,
    outcome: "pass",
    reason: null,
    detail: "",
    sim_time: 0,
    max_distance: 0,
    goal_x: null,
    progress: null,
    finished_at: null,
    end: { x: 0, y: 0, z: 0 },
    min_upright: 1,
    min_height: 99,
    action_rms: 0,
    mean_forward_speed: 0,
    decisions: 0,
    wall_ms: 0,
    crash_id: null,
    error_id: null,
  };
  let crash: CrashRecord | null = null;
  let error: ErrorLog | null = null;
  let runnerRef: PolicyRunner | null = null;

  try {
    const world = buildWorld(deps.baseXml, challenge);
    where = "compile_model";
    body = await buildBody(world.xml, world.finish);
    where = "init_policy";
    const runner = new PolicyRunner(body.mujoco, body.model, body.data, deps.spec, deps.infer);
    runnerRef = runner;
    runner.lift = world.spawnLift;
    const detector = new FallDetector(body.mujoco, body.model, body.data);
    const torsoId = body.bodyId("torso");
    runner.reset();
    let command = challenge.speed_mps;
    runner.command[0] = command;
    result.goal_x = world.goalX;
    if (deps.stage.hasWebGl && deps.isPreviewOn()) {
      deps.stage.attachBody(body, challenge, world.goalX, world.spawnLift);
    }
    deps.setLive({ body, runner });

    where = "simulate";
    const maxT =
      tc.maxSeconds > 0
        ? tc.maxSeconds
        : world.goalX !== null
          ? autoSeconds(world.goalX, challenge.speed_mps)
          : 12;
    let shoveIdx = 0;
    let speedIdx = 0;
    let shoveLeft = 0;
    const trace: Frame[] = [];
    let verdict: Verdict | null = null;
    let prevTime = 0;
    let actionSq = 0;
    let lastUi = performance.now();
    deps.setPace(0, performance.now());

    for (;;) {
      if (deps.isStopRequested()) throw new AgentError("aborted", "stopped by the user");
      const t = runner.time + 1e-6;
      while (speedIdx < tc.speedChanges.length && tc.speedChanges[speedIdx].t <= t) {
        const c = tc.speedChanges[speedIdx++];
        command = c.speed_mps;
        runner.command[0] = command;
        result.speed_changes.push({ t: c.t, speed_mps: c.speed_mps });
      }
      while (shoveIdx < tc.shoves.length && tc.shoves[shoveIdx] <= t) {
        shoveLeft = SHOVE_DECISIONS;
        result.shoves.push(tc.shoves[shoveIdx++]);
      }
      body.data.xfrc_applied[6 * torsoId] = shoveLeft > 0 ? SHOVE_FORCE_N : 0;
      if (shoveLeft > 0) shoveLeft--;

      await runner.decide();
      result.decisions++;

      const q = body.data.qpos;
      if (!Number.isFinite(q[0]) || !Number.isFinite(q[1]) || !Number.isFinite(q[2]) || !Number.isFinite(q[3]))
        throw new AgentError("numeric_instability", `the physics produced NaN at ${runner.time.toFixed(2)} s`);
      if (runner.time < prevTime - 1e-9)
        throw new AgentError("physics_reset", `MuJoCo reset itself at ${prevTime.toFixed(2)} s (unstable physics)`);
      prevTime = runner.time;
      const act = runner.lastAction;
      let sq = 0;
      for (let i = 0; i < act.length; i++) sq += act[i] * act[i];
      if (!Number.isFinite(sq))
        throw new AgentError(
          "inference",
          `a non-finite action at ${runner.time.toFixed(2)} s (the model returned NaN, or the physics feeding it went NaN)`,
        );
      actionSq += sq / act.length;

      trace.push({ t: runner.time, q: Array.from(q.slice(0, body.model.nq)) });
      while (trace.length > 1 && trace[0].t < runner.time - TRACE_SECONDS - 1e-6) trace.shift();

      const s = runner.status();
      result.min_upright = Math.min(result.min_upright, s.upright);
      result.min_height = Math.min(result.min_height, s.height);
      result.max_distance = Math.max(result.max_distance, q[0]);
      verdict = detector.check(runner.time, s.upright, s.height, command);
      if (verdict) break;
      if (world.goalX !== null && q[0] >= world.goalX) {
        result.finished_at = Number(runner.time.toFixed(2));
        break;
      }
      if (runner.time >= maxT) break;

      const now = performance.now();
      if (now - wall0 > WALL_LIMIT_MS)
        throw new AgentError("wall_timeout", `one run took over ${WALL_LIMIT_MS / 1000} s of real time`);
      if (now - lastUi > 30) {
        lastUi = now;
        deps.setTimeLabel(runner.time.toFixed(2));
        if (deps.stage.hasWebGl && deps.isPreviewOn()) {
          const pace = deps.getPace();
          const ahead = (runner.time - pace.sim) / deps.getPreviewRate() - (now - pace.wall) / 1000;
          if (ahead > 0.01) await sleep(Math.min(ahead * 1000, 100));
        }
        if (deps.isPaused()) {
          while (deps.isPaused() && !deps.isStopRequested()) await sleep(100);
          deps.setPace(runner.time, performance.now());
        }
        await yieldUi();
      }
    }

    result.sim_time = Number(runner.time.toFixed(2));
    result.end = { x: round(body.data.qpos[0]), y: round(body.data.qpos[1]), z: round(body.data.qpos[2]) };
    result.progress = world.goalX ? round(Math.min(1, Math.max(0, result.max_distance / world.goalX))) : null;
    result.mean_forward_speed = round(result.sim_time > 0 ? body.data.qpos[0] / result.sim_time : 0);
    result.action_rms = round(Math.sqrt(actionSq / Math.max(1, result.decisions)));
    result.min_height = round(result.min_height);
    result.max_distance = round(result.max_distance);
    result.min_upright = round(result.min_upright);
    if (verdict) {
      result.outcome = "fall";
      result.reason = verdict.reason;
      result.detail = verdict.detail;
      const modelInfo = deps.getModelInfo();
      const policyId = deps.getPolicyId();
      crash = {
        schema: 1,
        id: "crash-" + stamp(),
        created: new Date().toISOString(),
        policy: { id: policyId, label: modelInfo?.name ?? policyId, file: modelInfo?.name ?? policyId },
        challenge: { ...challenge, speed_mps: initialSpeed },
        speed_changes: result.speed_changes.filter((c) => c.t <= verdict!.time),
        shoves: result.shoves.filter((t0) => t0 <= verdict!.time).map((t0) => ({ t: t0, force_n: SHOVE_FORCE_N })),
        reason: verdict.reason,
        detail: verdict.detail,
        time: verdict.time,
        position: { x: verdict.x, y: verdict.y, z: verdict.z },
        last2s: deps.wantFrames()
          ? trace.map((f) => ({ t: round(f.t), q: f.q.map((n) => round(n)) }))
          : [],
      };
      result.crash_id = crash.id;
    } else if (result.finished_at !== null) {
      result.outcome = "pass";
      result.detail = `Reached the end in ${result.finished_at} s.`;
    } else if (tc.expect === "survive") {
      result.outcome = "pass";
      result.detail = `Stayed up for ${result.sim_time} s.`;
    } else {
      result.outcome = "timeout";
      result.reason = null;
      result.detail = `Did not reach the end in ${result.sim_time} s (got ${Math.round((result.progress ?? 0) * 100)}% of the way).`;
    }
  } catch (e) {
    const err = e as Error;
    const stageName = e instanceof AgentError ? e.stage : where;
    if (stageName === "aborted") {
      result.outcome = "error";
      result.detail = "aborted";
    } else {
      result.outcome = "error";
      result.detail = `${stageName}: ${err?.message ?? e}`;
      result.sim_time = Number((runnerRef?.time ?? 0).toFixed(2));
      error = deps.logError({
        stage: stageName,
        message: String(err?.message ?? e),
        stack: err?.stack ?? "",
        test_id: tc.id,
        challenge,
        sim_time: result.sim_time,
      });
      result.error_id = error.id;
      if (
        /abort|unreachable|out of bounds|memory|RuntimeError/i.test(String(err?.message ?? e)) ||
        stageName === "physics_reset"
      )
        resetMujocoModule();
    }
  } finally {
    deps.setLive(null);
    deps.stage.showIdleGrid();
    try {
      body?.dispose();
    } catch (e) {
      deps.logError({
        stage: "dispose",
        message: String((e as Error)?.message ?? e),
        stack: "",
        test_id: tc.id,
        challenge,
        sim_time: null,
      });
      resetMujocoModule();
    }
    result.wall_ms = Math.round(performance.now() - wall0);
    deps.setCurrentTestId(null);
  }
  return { result, crash, error };
}

export async function executeTestCase(tc: TestCase, phase: string, deps: ExecutorDeps): Promise<Simulated | null> {
  while (deps.isPaused() && !deps.isStopRequested()) await sleep(100);
  if (deps.isStopRequested()) return null;
  deps.setStatus(`${phase}: ${tc.label}`);
  const sim = await simulateTestCase(tc, deps);
  if (deps.isStopRequested() && sim.result.detail === "aborted") return null;
  deps.record(sim);
  return sim;
}

export async function runValidationChecks(deps: ExecutorDeps) {
  const inRange = (c: Challenge): string | null => {
    const within = (name: string, v: number, [lo, hi]: readonly [number, number]) =>
      Number.isFinite(v) && v >= lo && v <= hi ? null : `${name}=${v} outside ${lo}..${hi}`;
    return (
      within("rise_cm", c.rise_cm, LIMITS.rise_cm) ??
      within("tread_cm", c.tread_cm, LIMITS.tread_cm) ??
      within("steps", c.steps, LIMITS.steps) ??
      within("slope_deg", c.slope_deg, c.ground === "mountain" ? LIMITS.mountain_slope_deg : LIMITS.slope_deg) ??
      within("rough_cm", c.rough_cm, LIMITS.rough_cm) ??
      within("grip", c.grip, LIMITS.grip) ??
      within("speed_mps", c.speed_mps, LIMITS.speed_mps) ??
      (Number.isInteger(c.steps) ? null : `steps=${c.steps} is not a whole number`) ??
      (Number.isInteger(c.seed) && c.seed >= 0 ? null : `seed=${c.seed} is not a whole number >= 0`) ??
      (c.note.length <= 200 ? null : "note is longer than 200 characters")
    );
  };
  for (const v of VALIDATION_INPUTS) {
    if (deps.isStopRequested()) return;
    deps.setStatus(`Software check: ${v.name}`);
    let ok = true;
    let detail = "cleaned and compiled";
    try {
      const { challenge } = cleanChallenge(v.input);
      const bad = inRange(challenge);
      if (bad) {
        ok = false;
        detail = bad;
      } else {
        const world = buildWorld(deps.baseXml, challenge);
        const body = await buildBody(world.xml, world.finish);
        body.dispose();
        detail = `${challenge.ground} compiled`;
      }
    } catch (e) {
      ok = false;
      detail = String((e as Error)?.message ?? e);
      deps.logError({
        stage: "validation",
        message: `${v.name}: ${detail}`,
        stack: (e as Error)?.stack ?? "",
        test_id: null,
        challenge: null,
        sim_time: null,
      });
      resetMujocoModule();
    }
    deps.pushCheck({ id: "input-" + v.name.replace(/\W+/g, "-"), name: `Odd input: ${v.name}`, ok, detail });
    if (!ok)
      deps.logError({
        stage: "validation",
        message: `${v.name}: ${detail}`,
        stack: "",
        test_id: null,
        challenge: null,
        sim_time: null,
      });
    await yieldUi();
  }
}

export async function runDeterminismCheck(deps: ExecutorDeps) {
  const tc: TestCase = {
    id: "determinism",
    category: "flat",
    label: "determinism",
    shoves: [],
    speedChanges: [],
    maxSeconds: 3,
    expect: "survive",
    challenge: { ...DEFAULT_CHALLENGE, ground: "flat", speed_mps: 0.5, note: "agent determinism" },
  };
  deps.setStatus("Software check: same input, same walk");
  const a = await simulateTestCase(tc, deps);
  const b = await simulateTestCase(tc, deps);
  const ok =
    a.result.outcome !== "error" &&
    b.result.outcome !== "error" &&
    Math.abs(a.result.end.x - b.result.end.x) < 1e-6 &&
    Math.abs(a.result.end.z - b.result.end.z) < 1e-6;
  deps.pushCheck({
    id: "determinism",
    name: "Same input gives the same walk",
    ok,
    detail: ok
      ? `both runs ended at x = ${a.result.end.x} m`
      : `run 1 ended at x = ${a.result.end.x}, run 2 at x = ${b.result.end.x}. The model is not deterministic.`,
  });
}

export async function runBoundarySearch(b: Boundary, steps: number, deps: ExecutorDeps): Promise<BoundaryFinding> {
  const f: BoundaryFinding = {
    id: b.id,
    family: b.family,
    param: b.param,
    unit: b.unit,
    harder: b.harder,
    status: "limit_found",
    passes_up_to: null,
    fails_from: null,
    runs: 0,
    note: "",
  };
  const integer = b.param === "steps";
  const test = async (value: number): Promise<boolean | null> => {
    const c = boundaryChallenge(b, value);
    const sim = await executeTestCase(
      {
        id: `boundary-${b.id}-${value}`,
        category: "flat",
        label: `${b.id} = ${value} ${b.unit}`,
        challenge: c,
        shoves: [],
        speedChanges: [],
        maxSeconds: c.ground === "flat" || c.speed_mps < 0.2 ? 12 : 0,
        expect: c.ground === "flat" || c.speed_mps < 0.2 ? "survive" : "finish",
      },
      `Boundary ${b.id}`,
      deps,
    );
    if (!sim) return null;
    sim.result.category = "boundary";
    f.runs++;
    return sim.result.outcome === "pass" ? true : sim.result.outcome === "error" ? null : false;
  };
  const hardOk = await test(b.hard);
  if (hardOk === null) return { ...f, status: "error", note: "a run errored or was stopped" };
  if (hardOk)
    return {
      ...f,
      status: "passes_whole_range",
      passes_up_to: b.hard,
      fails_from: null,
      note: `passes the hardest value in the trained range (${b.hard} ${b.unit})`,
    };
  const easyOk = await test(b.easy);
  if (easyOk === null) return { ...f, status: "error", note: "a run errored or was stopped" };
  if (!easyOk)
    return {
      ...f,
      status: "fails_everywhere",
      passes_up_to: null,
      fails_from: b.easy,
      note: `fails even at the easiest value (${b.easy} ${b.unit})`,
    };
  let good = b.easy;
  let bad = b.hard;
  for (let i = 0; i < steps; i++) {
    let mid = (good + bad) / 2;
    mid = integer ? Math.round(mid) : Number(mid.toFixed(2));
    if (mid === good || mid === bad) break;
    const ok = await test(mid);
    if (ok === null)
      return { ...f, status: "error", passes_up_to: good, fails_from: bad, note: "a run errored or was stopped" };
    if (ok) good = mid;
    else bad = mid;
  }
  return {
    ...f,
    passes_up_to: good,
    fails_from: bad,
    note: "assumes the model gets steadily worse as the slider gets harder",
  };
}
