// Simulator page: one robot, any ground, with crash log, replay and re-run.
import * as ort from "onnxruntime-web/wasm";
import { PhysicsBody } from "./physicsBody.ts";
import { finishBoot, loadBinary } from "./boot.ts";
import { PolicyRunner, type PolicySpec } from "./policyRunner.ts";
import type { SensorPreset } from "./sensorModel.ts";
import {
  DEFAULT_CHALLENGE,
  PRESETS,
  challengeToQuery,
  cleanChallenge,
  type Challenge,
} from "./challenge.ts";
import { cleanCourse, proxyChallenge, type Course } from "./course.ts";
import { buildCourseWorld, type CourseWorld } from "./courseWorld.ts";
import { FootSlipTracker, buildCourseReport } from "./courseReport.ts";
import { REGRESSION_RATE } from "./courseRegression.ts";
import { CourseBuilder } from "./courseBuilder.ts";
import { buildWorld } from "./terrain.ts";
import { FallDetector, type Verdict } from "./fallDetector.ts";
import { warmAi } from "./askAi.ts";
import { exportText, loadCrashes, saveCrashes, type CrashRecord, type Frame } from "./crashLog.ts";
import { Telemetry } from "./compareCharts.ts";
import { createScanOverlay } from "./compareStage.ts";
import { ChallengeStage } from "./challengeStage.ts";
import { $, initChallengeControls } from "./challengeControls.ts";
import { parseShare, queryFor } from "./shareLink.ts";
import { initChallengeCrashUi, type PolicyVersion, type ReplayState, type ScriptState } from "./challengeCrashUi.ts";
import { createChallengeTelemetry } from "./challengeTelemetry.ts";

const base = import.meta.env.BASE_URL;
ort.env.wasm.wasmPaths = { wasm: base + "ort/ort-wasm-simd-threaded.wasm" };
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmBinary = await loadBinary("ort", base + "ort/ort-wasm-simd-threaded.wasm");

const POLICY_DT = 0.02;
const SHOVE_DECISIONS = 5;
const SHOVE_FORCE_N = 120;
const SHOVE_COOLDOWN_S = 1.0;
const SAMPLE_EVERY = 5;
const TRACE_SECONDS = 2;

type Shove = { t: number; force_n: number };
const stage = new ChallengeStage($("stage"), matchMedia("(prefers-reduced-motion: reduce)").matches);
const telemetry = createChallengeTelemetry();
const tele = new Telemetry($("cvDist"), $("cvUp"));

const baseXml = await (await fetch(base + "models/riglab.xml")).text();
const spec = (await (await fetch(base + "models/policy_spec.json")).json()) as PolicySpec;
const manifest = (await (await fetch(base + "models/policies.json")).json()) as {
  default: string;
  versions: PolicyVersion[];
};

let session!: ort.InferenceSession;
let currentPolicy!: PolicyVersion;
const infer = async (obs: Float32Array) => {
  const result = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]) });
  return result[session.outputNames[0]].data as Float32Array;
};
async function loadPolicy(v: PolicyVersion) {
  const bytes = await loadBinary("policy", base + "models/policies/" + v.file);
  session = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] });
  currentPolicy = v;
  $("card").textContent = v.card ?? "";
  syncUrl();
}

// Keep the address bar equal to a permalink for what is on screen, so reloading the page or
// copying the URL from the browser always gives the same challenge (or course) and policy.
let urlTimer = 0;
function syncUrl() {
  window.clearTimeout(urlTimer);
  urlTimer = window.setTimeout(() => {
    if (!challenge || !currentPolicy) return;
    try {
      const q = queryFor({ course: activeCourse, challenge, unclamped, policy: currentPolicy.id });
      history.replaceState(null, "", location.pathname + q + location.hash);
    } catch {
      // some browsers limit how often the address bar may change; the Share buttons still work
    }
  }, 250);
}

let body!: PhysicsBody;
let runner!: PolicyRunner;
let torsoId = 0;
let challenge!: Challenge;
let running = false;
let rate = 1;
let verdict: Verdict | null = null;
let stopOnFail = true;
let finishedAt: number | null = null;
let goalX: number | null = null;
let activeCourse: Course | null = null;
let activeCourseWorld: CourseWorld | null = null;
let timeLimit: number | null = null;
let timedOutAt: number | null = null;
let slipTracker: FootSlipTracker | null = null;
let detector!: FallDetector;
let busy = false;
let owed = 0;
let steps = 0;
let shoveLeft = 0;
let lastShove = -9;
let nextShoveAllowed = 0;
let shoves: Shove[] = [];

let initialSpeed = 0.5;
let turnRate = 0;
let unclamped = false;
let massScale = 1;
let motorScale = 1;
let sensorDelaySteps = 0;
let sensorPreset: SensorPreset = "ideal";
let showScan = true;
let pushBannerText = "Shoved";
let pushBannerUntil = 0;
let speedChanges: { t: number; speed_mps: number }[] = [];
let trace: Frame[] = [];
let fullTrace: Frame[] = [];
let pinnedGhost: { label: string; challengeKey: string; frames: Frame[] } | null = null;
let activeGhost: ReturnType<PhysicsBody["createGhost"]> | null = null;
let scanOverlay: ReturnType<typeof createScanOverlay> | null = null;

let crashes: CrashRecord[] = loadCrashes();
let replay: ReplayState | null = null;
let script: ScriptState | null = null;
let regressionRunning = false;
let roomActive = false;

const idle = async () => {
  while (busy) await new Promise((r) => setTimeout(r, 5));
};
const runLabel = () => {
  if (script && script.matched !== null) return "Done";
  if ((verdict && stopOnFail) || finishedAt !== null || timedOutAt !== null) return "Run again";
  return runner?.time > 0 ? "Resume" : "Run policy";
};
function setRunning(on: boolean) {
  running = on;
  const b = $<HTMLButtonElement>("run");
  b.textContent = on ? "Pause" : runLabel();
  b.dataset.on = String(on);
}
function syncScan() {
  if (scanOverlay && runner) scanOverlay.sync(runner.scanStarts, runner.scanHits, showScan);
}
const challengeKey = (c: Challenge) => JSON.stringify({ ...c, speed_mps: 0, note: "" });
function updateGhostBtn() {
  const b = $<HTMLButtonElement>("ghostBtn");
  const sameTerrain = pinnedGhost && challenge && pinnedGhost.challengeKey === challengeKey(challenge);
  if (sameTerrain) {
    b.disabled = false;
    b.textContent = `Clear ghost (${pinnedGhost!.label})`;
  } else {
    b.disabled = fullTrace.length < 2;
    b.textContent = "Pin ghost";
  }
}

function resetRobot() {
  setRunning(false);
  verdict = null;
  finishedAt = null;
  timedOutAt = null;
  detector.reset();
  owed = 0;
  steps = 0;
  shoveLeft = 0;
  lastShove = -9;
  nextShoveAllowed = 0;
  pushBannerUntil = 0;
  shoves = [];
  trace = [];
  fullTrace = [];
  speedChanges = [];
  initialSpeed = challenge.speed_mps;
  timeLimit = activeCourse && goalX !== null && initialSpeed >= 0.2 ? goalX / (0.5 * initialSpeed) + 3 : null;
  body.data.xfrc_applied.fill(0);
  runner.reset();
  slipTracker?.reset(body.data);
  runner.command[0] = challenge.speed_mps;
  runner.command[2] = turnRate;
  runner.sensorDelaySteps = sensorDelaySteps;
  runner.setSensorPreset(sensorPreset);
  body.redraw();
  syncScan();
  if (activeGhost && pinnedGhost?.frames.length) activeGhost.setPose(pinnedGhost.frames[0].q);
  updateGhostBtn();
  tele.reset();
  tele.setGoal(goalX);
  tele.push(0, 0, Math.max(0, body.data.qpos[0]), runner.status().upright);
  $("announce").textContent = "";
  telemetry.clearAnnounced();
}

function addCrash(v: Verdict) {
  const round = (n: number) => Number(n.toFixed(4));
  const id = "crash-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const baseRecord = {
    schema: 1 as const,
    id,
    created: new Date().toISOString(),
    policy: { id: currentPolicy.id, label: currentPolicy.label, file: currentPolicy.file },
    speed_changes: speedChanges.filter((c) => c.t <= v.time),
    shoves: shoves.filter((s) => s.t <= v.time),
    reason: v.reason,
    detail: v.detail,
    time: v.time,
    position: { x: v.x, y: v.y, z: v.z },
    last2s: trace.map((f) => ({ t: round(f.t), q: f.q.map(round) })),
  };
  let record: CrashRecord;
  if (activeCourse && activeCourseWorld) {
    const courseForRecord: Course = { ...activeCourse, speed_mps: initialSpeed };
    const pInfo = activeCourseWorld.pieceAt(v.x);
    const failingPieceIndex = pInfo
      ? pInfo.index
      : v.x < activeCourseWorld.pieces[0].x0
        ? 0
        : activeCourseWorld.pieces.length - 1;
    const challengeProxy = proxyChallenge(courseForRecord, failingPieceIndex, activeCourseWorld.gripAt(v.x).grip);
    const courseReport = buildCourseReport({
      course: courseForRecord,
      world: activeCourseWorld,
      verdict: v,
      scan: runner.lastScan(),
      slipMaxMps: slipTracker?.maxInLast2s(v.time) ?? null,
    });
    record = { ...baseRecord, challenge: challengeProxy, course: courseForRecord, course_report: courseReport };
  } else {
    record = { ...baseRecord, challenge: { ...challenge, speed_mps: initialSpeed } };
  }
  crashes = saveCrashes([record, ...crashes]);
  crashUi.renderCrashList(record.id);
}

function lockControls() {
  const locked = script !== null || replay !== null;
  $<HTMLInputElement>("speed").disabled = locked;
  $<HTMLButtonElement>("shove").disabled = locked;
  $<HTMLInputElement>("stopOnFail").disabled = locked;
  $<HTMLButtonElement>("run").disabled = replay !== null;
}

async function loadChallenge(input: unknown, extraChanges: string[] = []) {
  setRunning(false);
  activeCourse = null;
  activeCourseWorld = null;
  script = null;
  replay = null;
  lockControls();
  const cleaned = cleanChallenge(input, { unclamped });
  challenge = cleaned.challenge;
  const world = buildWorld(baseXml, challenge);
  const next = await PhysicsBody.fromXml(world.xml, world.finish);
  await idle();
  if (activeGhost) {
    activeGhost.dispose();
    activeGhost = null;
  }
  if (body) body.dispose();
  body = next;
  body.setSimParams(massScale, motorScale);
  stage.decorateBody(next, challenge, world.goalX, world.spawnLift);
  scanOverlay = createScanOverlay(next.root);
  if (pinnedGhost && pinnedGhost.challengeKey === challengeKey(challenge)) activeGhost = next.createGhost();

  runner = new PolicyRunner(body.mujoco, body.model, body.data, spec, infer);
  runner.lift = world.spawnLift;
  goalX = world.goalX;
  slipTracker = null;
  detector = new FallDetector(body.mujoco, body.model, body.data);
  torsoId = body.bodyId("torso");
  resetRobot();
  controls.setCourseModeUi(false);
  courseBuilder.setCourseState(null);
  controls.showChallenge([...extraChanges, ...cleaned.changes]);
  telemetry.paintScenario(goalX);
  ($("openCompare") as HTMLAnchorElement).href =
    "compare.html" + challengeToQuery(challenge, unclamped, { policies: [currentPolicy.id, ""] });
  syncUrl();
}

async function loadCourse(input: unknown) {
  setRunning(false);
  script = null;
  replay = null;
  lockControls();
  const cleaned = cleanCourse(input);
  const nextCourse = cleaned.course;
  const world = buildCourseWorld(baseXml, nextCourse);
  const next = await PhysicsBody.fromXml(world.xml, world.finish);
  activeCourse = nextCourse;
  activeCourseWorld = world;
  challenge = {
    ...DEFAULT_CHALLENGE,
    ground: "flat",
    speed_mps: activeCourse.speed_mps,
    grip: activeCourse.grip,
    seed: activeCourse.seed,
    note: activeCourse.name,
  };
  await idle();
  if (activeGhost) {
    activeGhost.dispose();
    activeGhost = null;
  }
  if (body) body.dispose();
  body = next;
  body.setSimParams(massScale, motorScale);
  const finishZ = world.pieces[world.pieces.length - 1]?.z1 ?? 0;
  stage.decorateBody(next, challenge, world.goalX, world.spawnLift, finishZ);
  scanOverlay = createScanOverlay(next.root);

  runner = new PolicyRunner(body.mujoco, body.model, body.data, spec, infer);
  runner.lift = world.spawnLift;
  goalX = world.goalX;
  slipTracker = new FootSlipTracker(body.mujoco, body.model);
  detector = new FallDetector(body.mujoco, body.model, body.data);
  torsoId = body.bodyId("torso");
  resetRobot();
  controls.setCourseModeUi(true);
  courseBuilder.setCourseState(activeCourse, cleaned.changes, cleaned.outside);
  controls.syncSpeed();
  $<HTMLTextAreaElement>("json").value = JSON.stringify(activeCourse, null, 2);
  telemetry.paintScenario(goalX);
  syncUrl();
}

const courseBuilder = new CourseBuilder({
  onLoadCourse: (course) => loadCourse(course),
  onExitCourse: () => loadChallenge(challenge),
  getCurrentChallenge: () => challenge,
});

const controls = initChallengeControls({
  stage,
  courseBuilder,
  getChallenge: () => challenge,
  getActiveCourse: () => activeCourse,
  getBody: () => body,
  getRunner: () => runner,
  getUnclamped: () => unclamped,
  getPolicyId: () => currentPolicy.id,
  setUnclamped: (v) => { unclamped = v; },
  getTurnRate: () => turnRate,
  setTurnRate: (v) => { turnRate = v; },
  setSimParams: (m, mo) => {
    massScale = m;
    motorScale = mo;
    body?.setSimParams(m, mo);
  },
  setSensorDelaySteps: (s) => {
    sensorDelaySteps = s;
    if (runner) runner.sensorDelaySteps = s;
  },
  setSensorPreset: (preset) => {
    sensorPreset = preset;
    if (runner) runner.setSensorPreset(preset);
  },
  setShowScan: (on) => {
    showScan = on;
    syncScan();
  },
  setStopOnFail: (on) => { stopOnFail = on; },
  setRate: (r) => {
    rate = r;
    document.querySelectorAll("#rateGrp button").forEach((b) =>
      b.setAttribute("aria-pressed", String(Number((b as HTMLElement).dataset.r) === r)),
    );
  },
  onSpeedChanged: (v) => {
    const t = Number(runner.time.toFixed(2));
    if (speedChanges.length && speedChanges[speedChanges.length - 1].t === t)
      speedChanges[speedChanges.length - 1].speed_mps = v;
    else speedChanges.push({ t, speed_mps: v });
  },
  loadChallenge,
  isRoomActive: () => roomActive,
  isRunning: () => running,
  toggleGhost: () => {
    const key = challengeKey(challenge);
    if (pinnedGhost && pinnedGhost.challengeKey === key) {
      pinnedGhost = null;
      if (activeGhost) {
        activeGhost.dispose();
        activeGhost = null;
      }
      updateGhostBtn();
      return;
    }
    if (fullTrace.length < 2) return;
    const tag = verdict ? `fell ${verdict.time.toFixed(1)}s` : finishedAt !== null ? `done ${finishedAt.toFixed(1)}s` : `${runner.time.toFixed(1)}s`;
    pinnedGhost = { label: `${currentPolicy.id.split("-")[0]} ${tag}`, challengeKey: key, frames: fullTrace.map((f) => ({ t: f.t, q: [...f.q] })) };
    if (activeGhost) activeGhost.dispose();
    activeGhost = body.createGhost();
    activeGhost.setPose(pinnedGhost.frames[0].q);
    updateGhostBtn();
  },
});

const policySel = $<HTMLSelectElement>("policy");
manifest.versions.forEach((v) => policySel.add(new Option(v.label, v.id)));
policySel.value = manifest.default;
policySel.onchange = async () => {
  const wasRunning = running;
  script = null;
  replay = null;
  lockControls();
  setRunning(false);
  await idle();
  await loadPolicy(manifest.versions.find((v) => v.id === policySel.value)!);
  resetRobot();
  if (wasRunning) setRunning(true);
};

const crashUi = initChallengeCrashUi({
  versions: manifest.versions,
  policySel,
  getCrashes: () => crashes,
  setCrashes: (next) => { crashes = next; },
  getCurrentPolicy: () => currentPolicy,
  loadPolicy,
  getChallenge: () => challenge,
  getActiveCourse: () => activeCourse,
  loadChallenge,
  loadCourse,
  setRunning,
  isRunning: () => running,
  idle,
  lockControls,
  setScript: (s) => { script = s; },
  setReplay: (r) => { replay = r; },
  clearVerdictState: () => { verdict = null; finishedAt = null; timedOutAt = null; },
  getRunSnapshot: () => ({ verdict, finishedAt, timedOutAt, x: body.data.qpos[0], time: runner.time }),
  setRegressionRunning: (on) => { regressionRunning = on; },
  isRegressionRunning: () => regressionRunning,
});

$("run").onclick = () => {
  if (replay || (script && script.matched !== null)) return;
  if (running) return setRunning(false);
  if (!script && ((verdict && stopOnFail) || finishedAt !== null || timedOutAt !== null)) resetRobot();
  setRunning(true);
};
$("reset").onclick = () => {
  script = null;
  replay = null;
  lockControls();
  resetRobot();
};
$("shove").onclick = () => {
  if (script || replay) return;
  if (!running) {
    pushBannerText = "Start run first";
    pushBannerUntil = performance.now() + 900;
    return;
  }
  if (shoveLeft > 0 || runner.time < nextShoveAllowed) {
    pushBannerText = `Cooldown ${Math.max(0.1, nextShoveAllowed - runner.time).toFixed(1)} s`;
    pushBannerUntil = performance.now() + 650;
    return;
  }
  shoveLeft = SHOVE_DECISIONS;
  lastShove = runner.time;
  nextShoveAllowed = runner.time + SHOVE_COOLDOWN_S;
  shoves.push({ t: Number(runner.time.toFixed(2)), force_n: SHOVE_FORCE_N });
  pushBannerText = "Shoved";
  pushBannerUntil = performance.now() + 550;
};
$("teleToggle").onclick = () => {
  const t = $("tele");
  const min = t.classList.toggle("min");
  $("teleToggle").textContent = min ? "Show charts" : "Hide charts";
  $("teleToggle").setAttribute("aria-expanded", String(!min));
  tele.draw();
};

function applyScript() {
  if (!script) return;
  const rec = script.record;
  const t = runner.time + 1e-6;
  while (script.speedIdx < rec.speed_changes.length && rec.speed_changes[script.speedIdx].t <= t) {
    const v = rec.speed_changes[script.speedIdx++].speed_mps;
    challenge.speed_mps = v;
    if (activeCourse) {
      activeCourse.speed_mps = v;
      courseBuilder.setSpeed(v);
    }
    runner.command[0] = v;
    controls.syncSpeed();
  }
  while (script.shoveIdx < rec.shoves.length && rec.shoves[script.shoveIdx].t <= t) {
    const sh = rec.shoves[script.shoveIdx++];
    shoveLeft = SHOVE_DECISIONS;
    lastShove = runner.time;
    shoves.push({ ...sh });
  }
}

async function catchUp() {
  busy = true;
  try {
    while (running && owed >= POLICY_DT) {
      owed -= POLICY_DT;
      if (script) applyScript();
      body.data.xfrc_applied[6 * torsoId] = shoveLeft > 0 ? SHOVE_FORCE_N : 0;
      if (shoveLeft > 0) shoveLeft--;
      slipTracker?.capturePrev(body.data);
      await runner.decide();
      slipTracker?.recordStep(body.model, body.data, runner.time, POLICY_DT);
      steps++;
      const qSnap = Array.from<number>(body.data.qpos.slice(0, body.model.nq));
      trace.push({ t: runner.time, q: qSnap });
      if (steps % 2 === 0 && fullTrace.length < 3000) fullTrace.push({ t: runner.time, q: qSnap });
      while (trace.length > 1 && trace[0].t < runner.time - TRACE_SECONDS - 1e-6) trace.shift();
      const s = runner.status();
      const hadVerdict = verdict !== null;
      const hadFinish = finishedAt !== null;
      if (!verdict) {
        verdict = detector.check(runner.time, s.upright, s.height, challenge.speed_mps);
        if (verdict && !script) addCrash(verdict);
      }
      if (goalX !== null && finishedAt === null && body.data.qpos[0] >= goalX) finishedAt = runner.time;
      const hadTimeout = timedOutAt !== null;
      if (activeCourse && !verdict && finishedAt === null && timedOutAt === null && timeLimit !== null && runner.time >= timeLimit) {
        timedOutAt = runner.time;
      }
      if (steps % SAMPLE_EVERY === 0 || (!hadVerdict && verdict) || (!hadFinish && finishedAt !== null) || (!hadTimeout && timedOutAt !== null)) {
        tele.push(0, runner.time, Math.max(0, body.data.qpos[0]), s.upright);
      }
      if (!hadVerdict && verdict) tele.end(0, verdict.time, "fell");
      else if (!hadFinish && !verdict && finishedAt !== null) tele.end(0, finishedAt, "done");
      else if (!hadTimeout && timedOutAt !== null) tele.end(0, timedOutAt, "fell");
      if (script && !script.regression && script.matched === null) {
        if (verdict) script.matched = verdict.reason === script.record.reason && Math.abs(verdict.time - script.record.time) < 0.05;
        else if (finishedAt !== null || runner.time > script.record.time + 3) script.matched = false;
      }
      if ((verdict && (stopOnFail || script)) || finishedAt !== null || timedOutAt !== null || (script && script.matched !== null)) {
        setRunning(false);
        body.data.xfrc_applied.fill(0);
      }
    }
    body.redraw();
    syncScan();
    updateGhostBtn();
  } catch (e) {
    setRunning(false);
    $("status").textContent = `ERROR: ${e}`;
    document.title = "ERROR";
  } finally {
    busy = false;
  }
}

warmAi();
const link = parseShare(location.search);
const linkedPolicy = manifest.versions.find((v) => v.id === link?.policy);
const startPolicy =
  linkedPolicy ?? manifest.versions.find((v) => v.id === manifest.default) ?? manifest.versions[0];
await loadPolicy(startPolicy);
policySel.value = startPolicy.id;
stage.setView("angle");
const linkNotes =
  link?.policy && !linkedPolicy
    ? [`this link asks for policy "${link.policy}", which is not in this app, so ${startPolicy.label} is used`]
    : [];
if (link?.kind === "course") {
  try {
    await loadCourse(link.raw);
  } catch {
    await loadChallenge(PRESETS["Flat ground"], ["the course in this link could not be built, so flat ground is loaded"]);
    controls.presetSel.value = "Flat ground";
  }
} else if (link) {
  unclamped = link.unclamped;
  await loadChallenge(link.raw, linkNotes);
} else {
  await loadChallenge(PRESETS["Flat ground"]);
  controls.presetSel.value = "Flat ground";
}

(window as unknown as { __app: unknown }).__app = {
  get runner() { return runner; },
  get body() { return body; },
  get challenge() { return challenge; },
  get activeCourse() { return activeCourse; },
  get activeCourseWorld() { return activeCourseWorld; },
  get shoves() { return shoves; },
  get verdict() { return verdict; },
  get finishedAt() { return finishedAt; },
  get timedOutAt() { return timedOutAt; },
  get timeLimit() { return timeLimit; },
  get detector() { return detector; },
  get goalX() { return goalX; },
  get policy() { return currentPolicy; },
  get crashes() { return crashes; },
  get script() { return script; },
  get replay() { return replay; },
  loadCourse,
  watchCrash: crashUi.watchCrash,
  rerunCrash: crashUi.rerunCrash,
  addCrash,
  exportText: () => exportText(crashes),
};

addEventListener("riglab:mode-request", (e) => {
  if (regressionRunning) e.preventDefault();
});
addEventListener("riglab:mode", (e) => {
  roomActive = (e as CustomEvent<{ mode: string }>).detail.mode === "room";
  if (roomActive) {
    setRunning(false);
    replay = null;
  }
});

let last = performance.now();
stage.renderer.setAnimationLoop((now) => {
  const dt = (now - last) / 1000;
  last = now;
  if (roomActive) return;
  if (running && !busy) {
    const k = regressionRunning ? REGRESSION_RATE : rate;
    owed = Math.min(owed + dt * k, 0.1 * k);
    void catchUp();
  }
  if (replay) {
    const first = replay.frames[0].t;
    const elapsed = first + ((now - replay.startedAt) / 1000) * replay.rate;
    let k = 0;
    while (k < replay.frames.length - 1 && replay.frames[k + 1].t <= elapsed) k++;
    body.data.qpos.set(replay.frames[k].q);
    body.data.qvel.fill(0);
    body.mujoco.mj_forward(body.model, body.data);
    body.redraw();
  }
  if (activeGhost && pinnedGhost?.frames.length && !replay) {
    const frames = pinnedGhost.frames;
    let k = 0;
    while (k < frames.length - 1 && frames[k + 1].t <= runner.time) k++;
    activeGhost.setPose(frames[k].q);
  }
  telemetry.paintUi({
    body,
    runner,
    challenge,
    activeCourse,
    activeCourseWorld,
    courseBuilder,
    running,
    stopOnFail,
    verdict,
    finishedAt,
    timedOutAt,
    timeLimit,
    goalX,
    shoves,
    lastShove,
    pushBannerText,
    pushBannerUntil,
    replay,
    script,
    runLabel: runLabel(),
  });
  tele.draw();
  stage.renderFrame(now, body.data.qpos);
});

finishBoot();
document.documentElement.dataset.ready = "1";
