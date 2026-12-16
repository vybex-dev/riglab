// Simulator page: one robot, any ground, with crash log, replay and re-run.
// Shares the 3D stage look (compareStage.ts) and telemetry charts (compareCharts.ts) with compare.ts.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import * as ort from "onnxruntime-web/wasm";
import { PhysicsBody, stageTheme } from "./physicsBody.ts";
import { finishBoot, loadBinary } from "./boot.ts";
import { PolicyRunner, type PolicySpec } from "./policyRunner.ts";
import {
  DEFAULT_CHALLENGE,
  EXTREME_LIMITS,
  LIMITS,
  PRESETS,
  challengeFromQuery,
  challengeToQuery,
  cleanChallenge,
  type Challenge,
  type Ground,
} from "./challenge.ts";
import {
  cleanCourse,
  describeCourse,
  proxyChallenge,
  type Course,
  type Piece,
} from "./course.ts";
import { buildCourseWorld, type CourseWorld } from "./courseWorld.ts";
import { FootSlipTracker, buildCourseReport } from "./courseReport.ts";
import {
  REGRESSION_RATE,
  downloadRegressionReport,
  regressionReportText,
  renderRegressionResults,
  runCourseRegression,
  type RegressionReport,
} from "./courseRegression.ts";
import { CourseBuilder } from "./courseBuilder.ts";
import { buildWorld } from "./terrain.ts";
import { FallDetector, type Verdict } from "./fallDetector.ts";
import { AiError, askAi, warmAi } from "./askAi.ts";
import { challengeFromAnswer, type AiAnswer } from "./aiChallenge.ts";
import {
  REASON_TEXT,
  describeChallenge,
  describeCrash,
  describeRecord,
  downloadText,
  exportText,
  loadCrashes,
  parseImport,
  saveCrashes,
  type CrashRecord,
  type Frame,
} from "./crashLog.ts";
import { mountCloudTrain } from "./cloudTrain.ts";
import { Telemetry } from "./compareCharts.ts";
import {
  FOG_COLOR,
  VIEWS,
  VIEW_NAMES,
  addCourseMarkers,
  createScanOverlay,
  skyTexture,
  type ViewName,
} from "./compareStage.ts";

const base = import.meta.env.BASE_URL;
ort.env.wasm.wasmPaths = { wasm: base + "ort/ort-wasm-simd-threaded.wasm" };
ort.env.wasm.numThreads = 1; // GitHub Pages cannot send the headers that more threads need
ort.env.wasm.wasmBinary = await loadBinary(
  "ort",
  base + "ort/ort-wasm-simd-threaded.wasm",
);

const POLICY_DT = 0.02;
const SHOVE_DECISIONS = 5; // a shove lasts 5 decisions = 0.1 s
const SHOVE_FORCE_N = 120;
const SHOVE_COOLDOWN_S = 1.0; // simulated seconds; presses inside this window are ignored
const SAMPLE_EVERY = 5; // one telemetry chart point per 0.1 s
const TRACE_SECONDS = 2;

type PolicyVersion = { id: string; label: string; file: string; card?: string };
type Shove = { t: number; force_n: number };

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const cap1 = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const statusEl = $("status");
const stage = $("stage");

// ------------------------------------------------------------------ scene (same look as compareStage.ts)
stageTheme.floor = 0xd5dbe1;
stageTheme.gridMajor = 0xb4bdc6;
stageTheme.gridMinor = 0xc9d0d7;

const scene = new THREE.Scene();
scene.background = skyTexture();
scene.fog = new THREE.Fog(FOG_COLOR, 9, 34);
scene.add(new THREE.HemisphereLight(0xffffff, 0x8a949e, 1.5));

const sun = new THREE.DirectionalLight(0xffffff, 2.1);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -3.2;
sun.shadow.camera.right = 3.2;
sun.shadow.camera.top = 3.2;
sun.shadow.camera.bottom = -3.2;
sun.shadow.camera.near = 0.5;
sun.shadow.camera.far = 16;
sun.shadow.intensity = 0.55;
sun.shadow.bias = -0.0005;
sun.shadow.normalBias = 0.02;
scene.add(sun, sun.target);

const camera = new THREE.PerspectiveCamera(38, 1, 0.05, 100);
camera.position.copy(new THREE.Vector3(0, 0.4, 0).add(VIEWS.angle));

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
stage.prepend(renderer.domElement);

function fitStage() {
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  if (!w || !h) return;
  camera.aspect = w / h;
  camera.setViewOffset(w, h, -w * 0.07, 0, w, h); // keep robot clear of the HUD card
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
}
new ResizeObserver(fitStage).observe(stage);
fitStage();

const controls = new OrbitControls(camera, renderer.domElement);
controls.enablePan = false;
controls.minDistance = 1.3;
controls.maxDistance = 9;
controls.maxPolarAngle = Math.PI / 2 - 0.03;
controls.target.set(0, 0.4, 0);

let tween: { from: THREE.Spherical; to: THREE.Spherical; t0: number } | null =
  null;
controls.addEventListener("start", () => {
  tween = null;
});

function setView(name: ViewName) {
  document
    .querySelectorAll("#viewGrp button")
    .forEach((b) =>
      b.setAttribute(
        "aria-pressed",
        String((b as HTMLElement).dataset.v === name),
      ),
    );
  const to = new THREE.Spherical().setFromVector3(VIEWS[name]);
  if (reduceMotion) {
    tween = null;
    camera.position
      .copy(controls.target)
      .add(new THREE.Vector3().setFromSpherical(to));
    return;
  }
  const offset = camera.position.clone().sub(controls.target);
  tween = {
    from: new THREE.Spherical().setFromVector3(offset),
    to,
    t0: performance.now(),
  };
}

// ------------------------------------------------------------------ policies
const baseXml = await (await fetch(base + "models/riglab.xml")).text();
const spec = (await (
  await fetch(base + "models/policy_spec.json")
).json()) as PolicySpec;
const manifest = (await (
  await fetch(base + "models/policies.json")
).json()) as { default: string; versions: PolicyVersion[] };

let session!: ort.InferenceSession;
let currentPolicy!: PolicyVersion;
const infer = async (obs: Float32Array) => {
  const result = await session.run({
    [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]),
  });
  return result[session.outputNames[0]].data as Float32Array;
};
async function loadPolicy(v: PolicyVersion) {
  const bytes = await loadBinary("policy", base + "models/policies/" + v.file);
  session = await ort.InferenceSession.create(bytes, {
    executionProviders: ["wasm"],
  });
  currentPolicy = v;
  $("card").textContent = v.card ?? "";
}

// ------------------------------------------------------------------ the live state
const tele = new Telemetry($("cvDist"), $("cvUp"));
let body!: PhysicsBody;
let runner!: PolicyRunner;
let torsoId = 0;
let challenge!: Challenge;
let running = false;
let rate = 1;
let verdict: Verdict | null = null; // only the FIRST failure is kept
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
let lastAiAnswer: Partial<AiAnswer> | null = null;
let massScale = 1;
let motorScale = 1;
let sensorDelaySteps = 0;
let showScan = true;
let pushBannerText = "Shoved";
let pushBannerUntil = 0;
let speedChanges: { t: number; speed_mps: number }[] = [];
let trace: Frame[] = [];
let fullTrace: Frame[] = [];
let pinnedGhost: {
  label: string;
  challengeKey: string;
  frames: Frame[];
} | null = null;
let activeGhost: ReturnType<PhysicsBody["createGhost"]> | null = null;
let scanOverlay: ReturnType<typeof createScanOverlay> | null = null;

let crashes: CrashRecord[] = loadCrashes();
let replay: {
  frames: Frame[];
  startedAt: number;
  rate: number;
  label: string;
} | null = null;
let script: {
  record: CrashRecord;
  shoveIdx: number;
  speedIdx: number;
  matched: boolean | null;
  regression?: boolean;
} | null = null;
let regressionRunning = false;
let lastRegression: RegressionReport | null = null;

const idle = async () => {
  while (busy) await new Promise((r) => setTimeout(r, 5));
};

const runLabel = () => {
  if (script && script.matched !== null) return "Done";
  if ((verdict && stopOnFail) || finishedAt !== null || timedOutAt !== null)
    return "Run again";
  return runner?.time > 0 ? "Resume" : "Run policy";
};
function setRunning(on: boolean) {
  running = on;
  const b = $<HTMLButtonElement>("run");
  b.textContent = on ? "Pause" : runLabel();
  b.dataset.on = String(on);
}

function syncScan() {
  if (scanOverlay && runner)
    scanOverlay.sync(runner.scanStarts, runner.scanHits, showScan);
}

const challengeKey = (c: Challenge) =>
  JSON.stringify({ ...c, speed_mps: 0, note: "" });

function updateGhostBtn() {
  const b = $<HTMLButtonElement>("ghostBtn");
  const sameTerrain =
    pinnedGhost &&
    challenge &&
    pinnedGhost.challengeKey === challengeKey(challenge);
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
  timeLimit =
    activeCourse && goalX !== null && initialSpeed >= 0.2
      ? goalX / (0.5 * initialSpeed) + 3
      : null;
  body.data.xfrc_applied.fill(0);
  runner.reset();
  slipTracker?.reset(body.data);
  runner.command[0] = challenge.speed_mps;
  runner.command[2] = turnRate;
  runner.sensorDelaySteps = sensorDelaySteps;
  body.redraw();
  syncScan();
  if (activeGhost && pinnedGhost?.frames.length)
    activeGhost.setPose(pinnedGhost.frames[0].q);
  updateGhostBtn();
  tele.reset();
  tele.setGoal(goalX);
  tele.push(0, 0, Math.max(0, body.data.qpos[0]), runner.status().upright);
  $("announce").textContent = "";
  cache.delete("announced");
}

function addCrash(v: Verdict) {
  const round = (n: number) => Number(n.toFixed(4));
  const id =
    "crash-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const baseRecord = {
    schema: 1 as const,
    id,
    created: new Date().toISOString(),
    policy: {
      id: currentPolicy.id,
      label: currentPolicy.label,
      file: currentPolicy.file,
    },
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
    const courseForRecord: Course = {
      ...activeCourse,
      speed_mps: initialSpeed,
    };
    const pInfo = activeCourseWorld.pieceAt(v.x);
    const failingPieceIndex = pInfo
      ? pInfo.index
      : v.x < activeCourseWorld.pieces[0].x0
        ? 0
        : activeCourseWorld.pieces.length - 1;
    const gripAtFailure = activeCourseWorld.gripAt(v.x).grip;
    const challengeProxy = proxyChallenge(
      courseForRecord,
      failingPieceIndex,
      gripAtFailure,
    );
    const courseReport = buildCourseReport({
      course: courseForRecord,
      world: activeCourseWorld,
      verdict: v,
      scan: runner.lastScan(),
      slipMaxMps: slipTracker?.maxInLast2s(v.time) ?? null,
    });
    record = {
      ...baseRecord,
      challenge: challengeProxy,
      course: courseForRecord,
      course_report: courseReport,
    };
  } else {
    record = {
      ...baseRecord,
      challenge: { ...challenge, speed_mps: initialSpeed },
    };
  }
  crashes = saveCrashes([record, ...crashes]);
  renderCrashList(record.id);
}

function setCourseModeUi(on: boolean) {
  $<HTMLSelectElement>("preset").disabled = on;
  $<HTMLTextAreaElement>("aiText").disabled = on;
  $<HTMLInputElement>("aiPhoto").disabled = on;
  $<HTMLButtonElement>("aiAsk").disabled = on;
  $<HTMLButtonElement>("aiPhotoClear").disabled = on;
  document
    .querySelectorAll<HTMLButtonElement>(
      "#groundChips button, #dirChips button",
    )
    .forEach((b) => (b.disabled = on));
  for (const { input } of sliderEls.values()) input.disabled = on;
  $<HTMLInputElement>("unclamped").disabled = on;
  $<HTMLInputElement>("seed").disabled = on;
  $<HTMLButtonElement>("newSeed").disabled = on;
  $<HTMLInputElement>("note").disabled = on;
  $<HTMLButtonElement>("loadJson").disabled = on;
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
  next.root.children
    .filter((o) => o instanceof THREE.AxesHelper)
    .forEach((o) => o.removeFromParent());
  addCourseMarkers(next.root, challenge, world.goalX, world.spawnLift);
  next.root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    m.receiveShadow = true;
    m.castShadow = !(m.geometry instanceof THREE.PlaneGeometry);
  });

  scanOverlay = createScanOverlay(next.root);

  if (pinnedGhost && pinnedGhost.challengeKey === challengeKey(challenge)) {
    activeGhost = next.createGhost();
  }

  scene.add(body.root);
  runner = new PolicyRunner(body.mujoco, body.model, body.data, spec, infer);
  runner.lift = world.spawnLift;
  goalX = world.goalX;
  slipTracker = null;
  detector = new FallDetector(body.mujoco, body.model, body.data);
  torsoId = body.bodyId("torso");
  resetRobot();
  setCourseModeUi(false);
  courseBuilder.setCourseState(null);
  showChallenge([...extraChanges, ...cleaned.changes]);
  paintScenario();
  ($("openCompare") as HTMLAnchorElement).href =
    "compare.html" + challengeToQuery(challenge, unclamped);
}

async function loadCourse(input: unknown) {
  setRunning(false);
  script = null;
  replay = null;
  lockControls();
  const cleaned = cleanCourse(input);
  const nextCourse = cleaned.course;
  // Build first, swap the page's state second: if MuJoCo rejects the course, the previous course stays loaded
  // and the builder can say so (it catches the error and puts its last good course back).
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
  next.root.children
    .filter((o) => o instanceof THREE.AxesHelper)
    .forEach((o) => o.removeFromParent());
  const beforeMarkers = next.root.children.length;
  addCourseMarkers(next.root, challenge, world.goalX, world.spawnLift);
  const finishZ = world.pieces[world.pieces.length - 1]?.z1 ?? 0;
  for (let i = beforeMarkers + 1; i < next.root.children.length; i++) {
    next.root.children[i].position.z += finishZ;
  }
  next.root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    m.receiveShadow = true;
    m.castShadow = !(m.geometry instanceof THREE.PlaneGeometry);
  });

  scanOverlay = createScanOverlay(next.root);
  scene.add(body.root);
  runner = new PolicyRunner(body.mujoco, body.model, body.data, spec, infer);
  runner.lift = world.spawnLift;
  goalX = world.goalX;
  slipTracker = new FootSlipTracker(body.mujoco, body.model);
  detector = new FallDetector(body.mujoco, body.model, body.data);
  torsoId = body.bodyId("torso");
  resetRobot();
  setCourseModeUi(true);
  courseBuilder.setCourseState(activeCourse, cleaned.changes, cleaned.outside);
  syncSpeed();
  $<HTMLTextAreaElement>("json").value = JSON.stringify(activeCourse, null, 2);
  paintScenario();
}

// ------------------------------------------------------------------ the challenge controls
type Slider = {
  key: keyof Challenge;
  label: string;
  grounds: Ground[];
  step: number;
  digits: number;
  unit: string;
};
const ALL: Ground[] = ["flat", "stairs", "slope", "mountain", "rough"];
const SLIDERS: Slider[] = [
  {
    key: "steps",
    label: "Number of stairs",
    grounds: ["stairs"],
    step: 1,
    digits: 0,
    unit: "",
  },
  {
    key: "rise_cm",
    label: "Stair height",
    grounds: ["stairs"],
    step: 0.5,
    digits: 1,
    unit: " cm",
  },
  {
    key: "tread_cm",
    label: "Stair depth",
    grounds: ["stairs"],
    step: 1,
    digits: 0,
    unit: " cm",
  },
  {
    key: "slope_deg",
    label: "Steepness",
    grounds: ["slope", "mountain"],
    step: 0.5,
    digits: 1,
    unit: "\u00b0",
  },
  {
    key: "rough_cm",
    label: "Bump size",
    grounds: ["rough", "mountain"],
    step: 0.5,
    digits: 1,
    unit: " cm",
  },
  {
    key: "grip",
    label: "Grip (1 = normal)",
    grounds: ALL,
    step: 0.05,
    digits: 2,
    unit: "",
  },
];
const rangeOf = (key: keyof Challenge): readonly [number, number] => {
  const src = unclamped ? EXTREME_LIMITS : LIMITS;
  return key === "slope_deg" && challenge.ground === "mountain"
    ? src.mountain_slope_deg
    : (src as Record<string, readonly [number, number]>)[key];
};
const paintRange = (input: HTMLInputElement) => {
  const lo = Number(input.min);
  const hi = Number(input.max);
  input.style.setProperty(
    "--p",
    `${hi > lo ? ((Number(input.value) - lo) / (hi - lo)) * 100 : 0}%`,
  );
};

const sliderEls = new Map<
  keyof Challenge,
  { row: HTMLElement; input: HTMLInputElement; out: HTMLElement; def: Slider }
>();
for (const def of SLIDERS) {
  const row = document.createElement("div");
  row.className = "f";
  const label = document.createElement("label");
  label.htmlFor = "f-" + def.key;
  label.textContent = def.label;
  const out = document.createElement("output");
  const input = document.createElement("input");
  input.type = "range";
  input.id = "f-" + def.key;
  row.append(label, out, input);
  $("fields").append(row);
  sliderEls.set(def.key, { row, input, out, def });
  input.oninput = () => {
    out.textContent = Number(input.value).toFixed(def.digits) + def.unit;
    paintRange(input);
  };
  input.onchange = () => void applyFields();
}

const speedInput = $<HTMLInputElement>("speed");
function syncSpeed() {
  const [, hi] = activeCourse
    ? [0, 1.5]
    : unclamped
      ? EXTREME_LIMITS.speed_mps
      : LIMITS.speed_mps;
  speedInput.min = "0";
  speedInput.max = String(hi);
  speedInput.step = "0.1";
  speedInput.value = String(challenge.speed_mps);
  $("speedV").textContent = challenge.speed_mps.toFixed(1) + " m/s";
  paintRange(speedInput);
}
speedInput.oninput = () => {
  const v = Number(speedInput.value);
  challenge.speed_mps = v;
  if (activeCourse) {
    activeCourse.speed_mps = v;
    courseBuilder.setSpeed(v);
  }
  syncSpeed();
  runner.command[0] = v; // live: no rebuild
  const t = Number(runner.time.toFixed(2));
  if (speedChanges.length && speedChanges[speedChanges.length - 1].t === t)
    speedChanges[speedChanges.length - 1].speed_mps = v;
  else speedChanges.push({ t, speed_mps: v });
  $<HTMLTextAreaElement>("json").value = JSON.stringify(
    activeCourse ?? challenge,
  );
};

const turnInput = $<HTMLInputElement>("turn");
function syncTurn() {
  turnInput.value = String(turnRate);
  $("turnV").textContent = `${turnRate.toFixed(1)} rad/s`;
  paintRange(turnInput);
}
syncTurn();
turnInput.oninput = () => {
  turnRate = Number(turnInput.value);
  syncTurn();
  if (runner) runner.command[2] = turnRate;
};

const presetSel = $<HTMLSelectElement>("preset");
Object.keys(PRESETS).forEach((name) => presetSel.add(new Option(name, name)));
presetSel.add(new Option("Custom", "__custom"));
const sameGround = (a: Challenge, b: Challenge) =>
  (Object.keys(a) as (keyof Challenge)[]).every(
    (k) => k === "speed_mps" || k === "note" || a[k] === b[k],
  );

function showChallenge(changes: string[] = []) {
  document
    .querySelectorAll<HTMLButtonElement>("#groundChips button")
    .forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.g === challenge.ground)),
    );
  $("dirChips").hidden =
    challenge.ground !== "stairs" && challenge.ground !== "slope";
  document
    .querySelectorAll<HTMLButtonElement>("#dirChips button")
    .forEach((b) =>
      b.setAttribute(
        "aria-pressed",
        String(b.dataset.d === challenge.direction),
      ),
    );
  for (const { row, input, out, def } of sliderEls.values()) {
    const [lo, hi] = rangeOf(def.key);
    input.min = String(lo);
    input.max = String(hi);
    input.step = String(def.step);
    input.value = String(challenge[def.key]);
    out.textContent = Number(challenge[def.key]).toFixed(def.digits) + def.unit;
    input.title = `${unclamped ? "Unclamped" : "Trained"} range: ${lo} to ${hi}`;
    paintRange(input);
    row.hidden = !def.grounds.includes(challenge.ground);
  }
  syncSpeed();
  $<HTMLInputElement>("unclamped").checked = unclamped;
  $<HTMLInputElement>("seed").value = String(challenge.seed);
  $("seedRow").hidden =
    challenge.ground !== "rough" && challenge.ground !== "mountain";
  $<HTMLInputElement>("note").value = challenge.note;
  $<HTMLTextAreaElement>("json").value = JSON.stringify(challenge);
  const match = Object.keys(PRESETS).find((n) =>
    sameGround(PRESETS[n], challenge),
  );
  presetSel.value = match ?? "__custom";
  const changesEl = $("changes");
  changesEl.className = changes.length ? "note warn" : "note";
  changesEl.textContent = changes.length
    ? (unclamped ? "Unclamped: " : "Scaled & clamped: ") + changes.join("; ")
    : unclamped
      ? "Clamp off — testing past trained range."
      : "";
}

async function applyFields() {
  if (activeCourse) return;
  lastAiAnswer = null;
  const next: Record<string, unknown> = { ...challenge };
  for (const { input, def } of sliderEls.values())
    next[def.key] = Number(input.value);
  next.seed = Number($<HTMLInputElement>("seed").value);
  next.note = $<HTMLInputElement>("note").value;
  await loadChallenge(next);
}

presetSel.onchange = () => {
  lastAiAnswer = null;
  if (presetSel.value !== "__custom")
    void loadChallenge(PRESETS[presetSel.value]);
};
document
  .querySelectorAll<HTMLButtonElement>("#groundChips button")
  .forEach((b) => {
    b.onclick = () => {
      lastAiAnswer = null;
      if (b.dataset.g === challenge.ground) return;
      void loadChallenge({ ...challenge, ground: b.dataset.g, note: "" });
    };
  });
document
  .querySelectorAll<HTMLButtonElement>("#dirChips button")
  .forEach((b) => {
    b.onclick = () => {
      lastAiAnswer = null;
      void loadChallenge({ ...challenge, direction: b.dataset.d, note: "" });
    };
  });
$<HTMLInputElement>("unclamped").onchange = () => {
  unclamped = $<HTMLInputElement>("unclamped").checked;
  if (lastAiAnswer) {
    const res = challengeFromAnswer(lastAiAnswer, { unclamped });
    if (res.ok) {
      void loadChallenge(res.challenge, res.changes);
      const aiClamp = $("aiClamp");
      aiClamp.className = res.changes.length ? "note warn" : "note";
      aiClamp.textContent = res.changes.length ? res.changes.join(" · ") : "";
      return;
    }
  }
  void loadChallenge(challenge);
};
$<HTMLInputElement>("seed").onchange = () => void applyFields();
$<HTMLInputElement>("note").onchange = () => void applyFields();
$("newSeed").onclick = () => {
  $<HTMLInputElement>("seed").value = String(
    Math.floor(Math.random() * 100000),
  );
  void applyFields();
};

// AI scenario builder
const aiStatus = $("aiStatus");
const aiClamp = $("aiClamp");
const aiPhoto = $<HTMLInputElement>("aiPhoto");
let photoPreviewUrl: string | null = null;
function setPhotoPreview(file: File | null) {
  if (photoPreviewUrl) {
    URL.revokeObjectURL(photoPreviewUrl);
    photoPreviewUrl = null;
  }
  $("aiPhotoLbl").textContent = file ? "Photo ready" : "Add photo";
  $("aiPhotoWrap").hidden = !file;
  if (file) {
    photoPreviewUrl = URL.createObjectURL(file);
    $<HTMLImageElement>("aiPhotoImg").src = photoPreviewUrl;
  }
}
aiPhoto.onchange = () => setPhotoPreview(aiPhoto.files?.[0] ?? null);
$("aiPhotoClear").onclick = () => {
  aiPhoto.value = "";
  setPhotoPreview(null);
};
function setAiStage(stageLabel: string, spin = true) {
  aiStatus.className = "note";
  if (spin)
    aiStatus.innerHTML = `<span class="ai-spin" aria-hidden="true"></span>${stageLabel}`;
  else aiStatus.textContent = stageLabel;
}
$("aiAsk").onclick = async () => {
  const button = $<HTMLButtonElement>("aiAsk");
  button.disabled = true;
  aiClamp.textContent = "";
  setAiStage("Reading prompt \u2192 Scaling \u2192 Building");
  try {
    const answer = await askAi(
      $<HTMLTextAreaElement>("aiText").value,
      aiPhoto.files?.[0] ?? null,
    );
    setAiStage("Scaling to robot \u2192 Building");
    const result = challengeFromAnswer(answer, { unclamped });
    if (!result.ok) throw new AiError(result.reason);
    lastAiAnswer = answer;
    setAiStage("Building 3D terrain...");
    await loadChallenge(result.challenge, result.changes);
    aiStatus.textContent =
      "Scenario built. Check the sliders, then press Run policy.";
    aiClamp.className = result.changes.length ? "note warn" : "note";
    aiClamp.textContent = result.changes.length
      ? result.changes.join(" \u00b7 ")
      : "";
  } catch (e) {
    aiStatus.className = "note err";
    aiStatus.textContent =
      (e instanceof AiError ? e.message : "Something went wrong.") +
      " You can pick a ready-made scenario below instead.";
    presetSel.focus();
  } finally {
    button.disabled = false;
  }
};

$("loadJson").onclick = () => {
  lastAiAnswer = null;
  try {
    void loadChallenge(JSON.parse($<HTMLTextAreaElement>("json").value));
  } catch {
    $("changes").className = "note err";
    $("changes").textContent = "That is not valid JSON.";
  }
};
$("copyJson").onclick = () =>
  void navigator.clipboard?.writeText($<HTMLTextAreaElement>("json").value);
$("shareLink").onclick = async () => {
  const url = `${location.origin}${location.pathname}${challengeToQuery(challenge, unclamped)}`;
  try {
    await navigator.clipboard?.writeText(url);
    $("shareNote").textContent = "Share link copied.";
  } catch {
    $("shareNote").textContent = url;
  }
};

// Sim-to-real test sliders & scan toggle
$<HTMLInputElement>("showScan").onchange = () => {
  showScan = $<HTMLInputElement>("showScan").checked;
  syncScan();
};
const bindSimSlider = (
  id: string,
  outId: string,
  fmt: (v: number) => string,
  apply: (v: number) => void,
) => {
  const el = $<HTMLInputElement>(id);
  paintRange(el);
  el.oninput = () => {
    const v = Number(el.value);
    $(outId).textContent = fmt(v);
    paintRange(el);
    apply(v);
  };
};
bindSimSlider(
  "simMass",
  "simMassV",
  (v) => `${v.toFixed(2)}\u00d7`,
  (v) => {
    massScale = v;
    body?.setSimParams(massScale, motorScale);
  },
);
bindSimSlider(
  "simMotor",
  "simMotorV",
  (v) => `${v.toFixed(2)}\u00d7`,
  (v) => {
    motorScale = v;
    body?.setSimParams(massScale, motorScale);
  },
);
bindSimSlider(
  "simDelay",
  "simDelayV",
  (v) => `${v} ms`,
  (v) => {
    sensorDelaySteps = Math.round(v / 20);
    if (runner) runner.sensorDelaySteps = sensorDelaySteps;
  },
);

// Ghost pinning
$("ghostBtn").onclick = () => {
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
  const tag = verdict
    ? `fell ${verdict.time.toFixed(1)}s`
    : finishedAt !== null
      ? `done ${finishedAt.toFixed(1)}s`
      : `${runner.time.toFixed(1)}s`;
  pinnedGhost = {
    label: `${currentPolicy.id.split("-")[0]} ${tag}`,
    challengeKey: key,
    frames: fullTrace.map((f) => ({ t: f.t, q: [...f.q] })),
  };
  if (activeGhost) activeGhost.dispose();
  activeGhost = body.createGhost();
  activeGhost.setPose(pinnedGhost.frames[0].q);
  updateGhostBtn();
};

// Voice commands (Web Speech API if available)
const SpeechRec =
  (
    window as unknown as {
      SpeechRecognition?: new () => unknown;
      webkitSpeechRecognition?: new () => unknown;
    }
  ).SpeechRecognition ||
  (window as unknown as { webkitSpeechRecognition?: new () => unknown })
    .webkitSpeechRecognition;
if (SpeechRec) {
  const voiceBtn = $<HTMLButtonElement>("voiceBtn");
  voiceBtn.hidden = false;
  let rec: {
    continuous: boolean;
    interimResults: boolean;
    lang: string;
    onresult: (e: unknown) => void;
    onend: () => void;
    start: () => void;
    stop: () => void;
  } | null = null;
  let listening = false;
  voiceBtn.onclick = () => {
    if (listening && rec) {
      rec.stop();
      return;
    }
    rec = new SpeechRec() as typeof rec;
    if (!rec) return;
    rec.continuous = true;
    rec.interimResults = false;
    rec.lang = "en-US";
    listening = true;
    voiceBtn.textContent = "Listening...";
    $("voiceStatus").textContent =
      'Say "faster", "slower", "left", "right", "straight", "shove", "run", or "stop".';
    rec.onresult = (ev: unknown) => {
      const e = ev as { results: ArrayLike<ArrayLike<{ transcript: string }>> };
      const phrase = e.results[e.results.length - 1][0].transcript
        .toLowerCase()
        .trim();
      $("voiceStatus").textContent = `Heard: "${phrase}"`;
      if (phrase.includes("faster")) {
        challenge.speed_mps = Math.min(
          Number(speedInput.max),
          Number((challenge.speed_mps + 0.2).toFixed(1)),
        );
        speedInput.dispatchEvent(new Event("input"));
      } else if (phrase.includes("slower")) {
        challenge.speed_mps = Math.max(
          0,
          Number((challenge.speed_mps - 0.2).toFixed(1)),
        );
        speedInput.dispatchEvent(new Event("input"));
      } else if (phrase.includes("left")) {
        turnRate = 0.4;
        syncTurn();
        if (runner) runner.command[2] = turnRate;
      } else if (phrase.includes("right")) {
        turnRate = -0.4;
        syncTurn();
        if (runner) runner.command[2] = turnRate;
      } else if (phrase.includes("straight")) {
        turnRate = 0;
        syncTurn();
        if (runner) runner.command[2] = 0;
      } else if (phrase.includes("shove") || phrase.includes("push")) {
        $("shove").click();
      } else if (phrase.includes("reset")) {
        $("reset").click();
      } else if (phrase.includes("stop") || phrase.includes("pause")) {
        if (running) $("run").click();
      } else if (
        phrase.includes("run") ||
        phrase.includes("walk") ||
        phrase.includes("go")
      ) {
        if (!running) $("run").click();
      }
    };
    rec.onend = () => {
      listening = false;
      voiceBtn.textContent = "Voice";
    };
    rec.start();
  };
}

// ------------------------------------------------------------------ policy picker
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

// ------------------------------------------------------------------ run, shove, reset, rate, camera
$("run").onclick = () => {
  if (replay || (script && script.matched !== null)) return;
  if (running) return setRunning(false);
  if (
    !script &&
    ((verdict && stopOnFail) || finishedAt !== null || timedOutAt !== null)
  )
    resetRobot();
  setRunning(true);
};
$("reset").onclick = () => {
  script = null;
  replay = null;
  lockControls();
  resetRobot();
};
$<HTMLInputElement>("stopOnFail").onchange = (e) => {
  stopOnFail = (e.target as HTMLInputElement).checked;
};
const flashPush = (msg: string, ms = 750) => {
  pushBannerText = msg;
  pushBannerUntil = performance.now() + ms;
};
$("shove").onclick = () => {
  if (script || replay) return;
  if (!running) {
    flashPush("Start run first", 900);
    return;
  }
  if (shoveLeft > 0 || runner.time < nextShoveAllowed) {
    const rem = Math.max(0.1, nextShoveAllowed - runner.time);
    flashPush(`Cooldown ${rem.toFixed(1)} s`, 650);
    return;
  }
  shoveLeft = SHOVE_DECISIONS;
  lastShove = runner.time;
  nextShoveAllowed = runner.time + SHOVE_COOLDOWN_S;
  shoves.push({ t: Number(runner.time.toFixed(2)), force_n: SHOVE_FORCE_N });
  flashPush("Shoved", 550);
};

function setRate(r: number) {
  rate = r;
  document
    .querySelectorAll("#rateGrp button")
    .forEach((b) =>
      b.setAttribute(
        "aria-pressed",
        String(Number((b as HTMLElement).dataset.r) === r),
      ),
    );
}
document
  .querySelectorAll<HTMLButtonElement>("#rateGrp button")
  .forEach((b) => (b.onclick = () => setRate(Number(b.dataset.r))));

document
  .querySelectorAll<HTMLButtonElement>("#viewGrp button")
  .forEach((b) => (b.onclick = () => setView(b.dataset.v as ViewName)));
const zoom = (d: number) =>
  renderer.domElement.dispatchEvent(
    new WheelEvent("wheel", {
      deltaY: d * 240,
      bubbles: true,
      cancelable: true,
    }),
  );
for (const [id, d] of [
  ["zoomIn", -1],
  ["zoomOut", 1],
] as const) {
  let t: number;
  const b = $(id);
  b.onpointerdown = (e) => {
    e.preventDefault();
    zoom(d);
    t = window.setInterval(() => zoom(d), 70);
  };
  ["pointerup", "pointerleave", "pointercancel"].forEach((ev) =>
    b.addEventListener(ev, () => clearInterval(t)),
  );
}

addEventListener("keydown", (e) => {
  if (roomActive) return; // the Room tab has its own keys
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const tag = document.activeElement?.tagName ?? "";
  const k = e.key.toLowerCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return;
  if (
    tag === "INPUT" &&
    (document.activeElement as HTMLInputElement).type !== "range"
  )
    return;
  if (tag === "BUTTON" && (k === " " || k === "enter")) return;
  if (k === " ") {
    e.preventDefault();
    $("run").click();
  } else if (k === "r") $("reset").click();
  else if (k === "s") $("shove").click();
  else if (k === "arrowleft") {
    e.preventDefault();
    turnRate = Math.min(0.5, Number((turnRate + 0.1).toFixed(1)));
    syncTurn();
    if (runner) runner.command[2] = turnRate;
  } else if (k === "arrowright") {
    e.preventDefault();
    turnRate = Math.max(-0.5, Number((turnRate - 0.1).toFixed(1)));
    syncTurn();
    if (runner) runner.command[2] = turnRate;
  } else if (k === "arrowup") {
    e.preventDefault();
    challenge.speed_mps = Math.min(
      Number(speedInput.max),
      Number((challenge.speed_mps + 0.1).toFixed(1)),
    );
    speedInput.dispatchEvent(new Event("input"));
  } else if (k === "arrowdown") {
    e.preventDefault();
    challenge.speed_mps = Math.max(
      0,
      Number((challenge.speed_mps - 0.1).toFixed(1)),
    );
    speedInput.dispatchEvent(new Event("input"));
  } else if (k === "+" || k === "=") zoom(-1);
  else if (k === "-") zoom(1);
  else if (/^[1-5]$/.test(k)) setView(VIEW_NAMES[Number(k) - 1]);
});

// ------------------------------------------------------------------ simulation step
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
      if (steps % 2 === 0 && fullTrace.length < 3000)
        fullTrace.push({ t: runner.time, q: qSnap });
      while (
        trace.length > 1 &&
        trace[0].t < runner.time - TRACE_SECONDS - 1e-6
      )
        trace.shift();
      const s = runner.status();
      const hadVerdict = verdict !== null;
      const hadFinish = finishedAt !== null;
      if (!verdict) {
        verdict = detector.check(
          runner.time,
          s.upright,
          s.height,
          challenge.speed_mps,
        );
        if (verdict && !script) addCrash(verdict); // only real runs are logged, never re-runs
      }
      if (goalX !== null && finishedAt === null && body.data.qpos[0] >= goalX)
        finishedAt = runner.time;
      const hadTimeout = timedOutAt !== null;
      if (
        activeCourse &&
        !verdict &&
        finishedAt === null &&
        timedOutAt === null &&
        timeLimit !== null &&
        runner.time >= timeLimit
      ) {
        timedOutAt = runner.time;
      }
      if (
        steps % SAMPLE_EVERY === 0 ||
        (!hadVerdict && verdict) ||
        (!hadFinish && finishedAt !== null) ||
        (!hadTimeout && timedOutAt !== null)
      ) {
        tele.push(0, runner.time, Math.max(0, body.data.qpos[0]), s.upright);
      }
      if (!hadVerdict && verdict) tele.end(0, verdict.time, "fell");
      else if (!hadFinish && !verdict && finishedAt !== null)
        tele.end(0, finishedAt, "done");
      else if (!hadTimeout && timedOutAt !== null)
        tele.end(0, timedOutAt, "fell");
      if (script && !script.regression && script.matched === null) {
        if (verdict)
          script.matched =
            verdict.reason === script.record.reason &&
            Math.abs(verdict.time - script.record.time) < 0.05;
        else if (finishedAt !== null || runner.time > script.record.time + 3)
          script.matched = false;
      }
      if (
        (verdict && (stopOnFail || script)) ||
        finishedAt !== null ||
        timedOutAt !== null ||
        (script && script.matched !== null)
      ) {
        setRunning(false);
        body.data.xfrc_applied.fill(0);
      }
    }
    body.redraw();
    syncScan();
    updateGhostBtn();
  } catch (e) {
    setRunning(false);
    statusEl.textContent = `ERROR: ${e}`;
    document.title = "ERROR";
  } finally {
    busy = false;
  }
}

// ------------------------------------------------------------------ the crash log: list, watch, re-run, export
function applyScript() {
  if (!script) return;
  const rec = script.record;
  const t = runner.time + 1e-6;
  while (
    script.speedIdx < rec.speed_changes.length &&
    rec.speed_changes[script.speedIdx].t <= t
  ) {
    const v = rec.speed_changes[script.speedIdx++].speed_mps;
    challenge.speed_mps = v;
    if (activeCourse) {
      activeCourse.speed_mps = v;
      courseBuilder.setSpeed(v);
    }
    runner.command[0] = v;
    syncSpeed();
  }
  while (
    script.shoveIdx < rec.shoves.length &&
    rec.shoves[script.shoveIdx].t <= t
  ) {
    const sh = rec.shoves[script.shoveIdx++];
    shoveLeft = SHOVE_DECISIONS;
    lastShove = runner.time;
    shoves.push({ ...sh });
  }
}

function lockControls() {
  const locked = script !== null || replay !== null;
  $<HTMLInputElement>("speed").disabled = locked;
  $<HTMLButtonElement>("shove").disabled = locked;
  $<HTMLInputElement>("stopOnFail").disabled = locked;
  $<HTMLButtonElement>("run").disabled = replay !== null;
}

const crashList = $<HTMLSelectElement>("crashList");
const selectedCrash = () =>
  crashes.find((c) => c.id === crashList.value) ?? null;

const courseKey = (c: Course) =>
  JSON.stringify({ ...c, name: "", note: "", speed_mps: 0 });

function renderCrashList(select?: string) {
  const keep = select ?? crashList.value;
  crashList.replaceChildren();
  crashes.forEach((c, i) =>
    crashList.add(
      new Option(
        `#${crashes.length - i}   ${describeRecord(c)} at ${c.time.toFixed(1)} s`,
        c.id,
      ),
    ),
  );
  if (crashes.some((c) => c.id === keep)) crashList.value = keep;
  else if (crashes.length) crashList.selectedIndex = 0;
  $("crashCount").textContent = crashes.length
    ? `${crashes.length} saved`
    : "0 saved";
  cloudTrain.setFalls(crashes.length);
  const empty = crashes.length === 0;
  crashList.hidden = empty;
  $<HTMLButtonElement>("watchCrash").disabled = empty;
  $<HTMLButtonElement>("rerunCrash").disabled = empty;
  $<HTMLButtonElement>("deleteCrash").disabled = empty;
  $<HTMLButtonElement>("exportCrashes").disabled = empty;
  $<HTMLButtonElement>("clearCrashes").disabled = empty;
  showCrashInfo();
}
function showCrashInfo() {
  const c = selectedCrash();
  if (!c) {
    $("crashInfo").textContent =
      "No crashes saved on this device yet. Make the robot fall and it will appear here.";
    return;
  }
  if (c.course_report) {
    const rep = c.course_report;
    $("crashInfo").textContent =
      `${rep.cause_line}\n` +
      `Triage: ${rep.triage.kind} — ${rep.triage.why}\n` +
      `${c.policy.label} | seed ${c.course?.seed ?? c.challenge.seed} | ${c.shoves.length} shove(s) | x = ${c.position.x.toFixed(2)} m | ${new Date(c.created).toLocaleString()}`;
    return;
  }
  $("crashInfo").textContent =
    `${cap1(REASON_TEXT[c.reason])}. ${c.detail}\n` +
    `${c.policy.label} | seed ${c.challenge.seed} | ${c.shoves.length} shove(s) | x = ${c.position.x.toFixed(2)} m | ${new Date(c.created).toLocaleString()}`;
}
crashList.onchange = showCrashInfo;

async function watchCrash() {
  const c = selectedCrash();
  if (!c || !c.last2s.length) return;
  setRunning(false);
  await idle();
  if (c.course) {
    if (!activeCourse || courseKey(activeCourse) !== courseKey(c.course))
      await loadCourse(c.course);
  } else if (
    activeCourse !== null ||
    challenge.ground !== c.challenge.ground ||
    JSON.stringify({ ...challenge, speed_mps: 0, note: "" }) !==
      JSON.stringify({ ...c.challenge, speed_mps: 0, note: "" })
  ) {
    await loadChallenge(c.challenge);
  }
  script = null;
  verdict = null;
  finishedAt = null;
  timedOutAt = null;
  replay = {
    frames: c.last2s,
    startedAt: performance.now(),
    rate: $<HTMLInputElement>("slowmo").checked ? 0.25 : 1,
    label: describeCrash(c),
  };
  lockControls();
}

async function rerunCrash() {
  const c = selectedCrash();
  if (!c) return;
  const version = manifest.versions.find((v) => v.id === c.policy.id);
  if (!version) {
    $("crashInfo").textContent =
      `This crash was made with policy "${c.policy.id}", which is not in this app's policy list, so it cannot be re-run.`;
    return;
  }
  setRunning(false);
  await idle();
  if (currentPolicy.id !== version.id) {
    await loadPolicy(version);
    policySel.value = version.id;
  }
  if (c.course) await loadCourse(c.course);
  else await loadChallenge(c.challenge);
  script = { record: c, shoveIdx: 0, speedIdx: 0, matched: null };
  lockControls();
  setRunning(true);
}

$("watchCrash").onclick = () => void watchCrash();
$("rerunCrash").onclick = () => void rerunCrash();
$("rerunCourseCrashes").onclick = async () => {
  if (regressionRunning) return;
  if (!crashes.some((c) => Boolean(c.course))) {
    $("regressionStatus").textContent = "There are no course crashes saved.";
    $("regressionPanel").hidden = true;
    return;
  }
  const btn = $<HTMLButtonElement>("rerunCourseCrashes");
  const prevCourse = activeCourse
    ? (JSON.parse(JSON.stringify(activeCourse)) as Course)
    : null;
  const prevChallenge = { ...challenge };
  regressionRunning = true;
  btn.disabled = true;
  cloudTrain.setBlocked("Wait for the course re-run to finish.");
  $("regressionPanel").hidden = true;
  try {
    const report = await runCourseRegression(crashes, {
      getPolicy: () => ({ id: currentPolicy.id, label: currentPolicy.label }),
      onProgress: (text) => {
        $("regressionStatus").textContent = text;
      },
      runOneCourseCrash: async (rec) => {
        setRunning(false);
        await idle();
        await loadCourse(rec.course!);
        script = {
          record: rec,
          shoveIdx: 0,
          speedIdx: 0,
          matched: null,
          regression: true,
        };
        lockControls();
        setRunning(true);
        while (running) await new Promise((r) => setTimeout(r, 30));
        await idle();
        return {
          verdict,
          finishedAt,
          timedOutAt,
          x: body.data.qpos[0],
          time: runner.time,
        };
      },
    });
    if (report) {
      lastRegression = report;
      $("regressionStatus").textContent = "";
      $("regressionPanel").hidden = false;
      renderRegressionResults(
        report,
        $("regressionTableWrap"),
        $("regressionSummary"),
      );
    }
  } finally {
    regressionRunning = false;
    cloudTrain.setBlocked("");
    script = null;
    if (prevCourse) await loadCourse(prevCourse);
    else await loadChallenge(prevChallenge);
    lockControls();
    btn.disabled = false;
  }
};
$("regressionCopy").onclick = () => {
  if (lastRegression)
    void navigator.clipboard?.writeText(regressionReportText(lastRegression));
};
$("regressionDownload").onclick = () => {
  if (lastRegression) downloadRegressionReport(lastRegression);
};
$("deleteCrash").onclick = () => {
  const id = crashList.value;
  crashes = saveCrashes(crashes.filter((c) => c.id !== id));
  renderCrashList();
};
$("clearCrashes").onclick = () => {
  if (
    crashes.length &&
    confirm(`Delete all ${crashes.length} saved crashes from this device?`)
  ) {
    crashes = saveCrashes([]);
    renderCrashList();
  }
};
$("exportCrashes").onclick = () => {
  if (crashes.length) downloadText("riglab_crashes.json", exportText(crashes));
};
const importFile = $<HTMLInputElement>("importFile");
$("importCrashes").onclick = () => importFile.click();
importFile.onchange = async () => {
  const file = importFile.files?.[0];
  if (!file) return;
  try {
    const { records, skipped } = parseImport(await file.text());
    const have = new Set(crashes.map((c) => c.id));
    const fresh = records.filter((r) => !have.has(r.id));
    crashes = saveCrashes([...fresh, ...crashes]);
    renderCrashList();
    $("crashInfo").textContent =
      `Imported ${fresh.length} crash(es)` +
      (skipped ? `, skipped ${skipped} that were not valid` : "") +
      ".";
  } catch {
    $("crashInfo").textContent = "That file is not a riglab crash export.";
  }
  importFile.value = "";
};

// "Train from these falls": the same card as on the Auto agent page (cloudTrain.ts). The falls leave the log only after the
// training service has accepted the run, and only the ones that were sent, so the next run never mixes in old falls.
const cloudTrain = mountCloudTrain({
  report: () => ({ crashes }),
  removeSent: (sent) => {
    const gone = new Set(sent.map((c) => c.id));
    crashes = saveCrashes(crashes.filter((c) => !gone.has(c.id)));
    renderCrashList();
  },
  restore: (records) => {
    const have = new Set(crashes.map((c) => c.id));
    crashes = saveCrashes([
      ...records.filter((r) => !have.has(r.id)),
      ...crashes,
    ]);
    renderCrashList();
  },
});
renderCrashList();

// ------------------------------------------------------------------ telemetry strip
const cache = new Map<string, string>();
const put = (id: string, v: string) => {
  if (cache.get(id) !== v) {
    cache.set(id, v);
    $(id).textContent = v;
  }
};
const pieceShortLabel = (p: Piece) =>
  p.type === "stairs" || p.type === "slope"
    ? `${p.type} ${p.direction}`
    : p.type;
const scenarioLine = () =>
  activeCourse
    ? `${activeCourse.name}: ${describeCourse(activeCourse)}, asked ${activeCourse.speed_mps.toFixed(1)} m/s`
    : `${cap1(describeChallenge(challenge))}, grip ${challenge.grip.toFixed(2)}, asked ${challenge.speed_mps.toFixed(1)} m/s`;
function paintScenario() {
  $("flag").hidden = goalX === null;
  put(
    "endLbl",
    goalX === null ? "Open ground" : `Finish, ${goalX.toFixed(1)} m`,
  );
}
$("teleToggle").onclick = () => {
  const t = $("tele");
  const min = t.classList.toggle("min");
  $("teleToggle").textContent = min ? "Show charts" : "Hide charts";
  $("teleToggle").setAttribute("aria-expanded", String(!min));
  tele.draw();
};

function paintUi() {
  const s = runner.status();
  const q = body.data.qpos;
  const dist = Math.max(0, q[0]);
  const hud = $("hud");
  const why = $("why");
  const pill = $("pillState");

  let tone: "idle" | "run" | "fell" | "done" = "idle";
  let label = runner.time > 0 ? "Paused" : "Ready";
  let whyText = "";
  let head = runner.time > 0 ? "Paused" : "Ready to walk";
  let sub =
    runner.time > 0
      ? `Reached ${dist.toFixed(2)} m so far.`
      : "Pick a scenario or describe the ground, then press Run policy.";
  let headTone: "idle" | "win" | "loss" = "idle";
  let pillText = "";
  let pillTone = "";

  if (replay) {
    tone = "run";
    label = "Replaying fall";
    whyText = "Last 2 s";
    head = "Replaying saved crash";
    sub = replay.label;
    pillText = "Replay";
    pillTone = "live";
  } else if (script && script.matched !== null) {
    if (script.matched) {
      tone = "fell";
      label = `Reproduced at ${verdict!.time.toFixed(1)} s`;
      whyText = cap1(REASON_TEXT[verdict!.reason]);
      head = "Crash reproduced";
      headTone = "loss";
      sub = `${cap1(REASON_TEXT[verdict!.reason])} at ${verdict!.time.toFixed(1)} s (saved: ${script.record.time.toFixed(1)} s).`;
      pillText = "Matched";
      pillTone = "lose";
    } else if (verdict) {
      tone = "fell";
      label = `Fell at ${verdict.time.toFixed(1)} s`;
      whyText = cap1(REASON_TEXT[verdict.reason]);
      head = "Crashed differently";
      headTone = "loss";
      sub = `${cap1(REASON_TEXT[verdict.reason])} at ${verdict.time.toFixed(1)} s (saved: ${REASON_TEXT[script.record.reason]} at ${script.record.time.toFixed(1)} s).`;
      pillText = "Changed";
      pillTone = "live";
    } else {
      tone = "done";
      label = "Did not crash";
      head = "Re-run stayed up";
      headTone = "win";
      sub = `Did not crash (saved: ${REASON_TEXT[script.record.reason]} at ${script.record.time.toFixed(1)} s).`;
      pillText = "Stayed up";
      pillTone = "win";
    }
  } else if (verdict) {
    tone = "fell";
    label = `Fell at ${verdict.time.toFixed(1)} s`;
    whyText = cap1(REASON_TEXT[verdict.reason]);
    head = `Fell at ${verdict.time.toFixed(1)} s`;
    headTone = "loss";
    sub =
      `${cap1(REASON_TEXT[verdict.reason])} at x = ${verdict.x.toFixed(2)} m. ${verdict.detail}` +
      (running ? " Still running." : "");
    pillText = "Fell";
    pillTone = "lose";
  } else if (finishedAt !== null) {
    tone = "done";
    label = activeCourse
      ? `Passed in ${finishedAt.toFixed(1)} s`
      : `Finished in ${finishedAt.toFixed(1)} s`;
    head = label;
    headTone = "win";
    sub = `Reached the ${goalX!.toFixed(1)} m finish with ${shoves.length} shove(s).`;
    pillText = activeCourse ? "Passed" : "Finished";
    pillTone = "win";
  } else if (timedOutAt !== null) {
    tone = "fell";
    label = `Timed out at ${dist.toFixed(1)} m`;
    head = label;
    headTone = "loss";
    sub = `Reached ${dist.toFixed(1)} m before the ${timeLimit!.toFixed(1)} s time limit without falling.`;
    pillText = "Timed out";
    pillTone = "lose";
  } else if (running) {
    tone = "run";
    label = script ? "Re-running crash" : "Walking";
    head = script ? "Re-running saved crash" : "Walking";
    sub = `${dist.toFixed(2)} m covered, ${shoves.length} shove(s).`;
  }

  if (hud.dataset.tone !== tone) hud.dataset.tone = tone;
  put("status", label);
  why.hidden = !whyText;
  if (whyText) {
    put("why", whyText);
    why.title = verdict?.detail ?? "";
  }
  pill.hidden = !pillText;
  if (pillText) {
    put("pillState", pillText);
    pill.dataset.tone = pillTone;
  }
  put("t_time", runner.time.toFixed(1));
  const tLeftEl = $("t_left");
  if (timeLimit !== null) {
    const left = Math.max(0, timeLimit - runner.time);
    tLeftEl.hidden = false;
    put("t_left", ` \u00b7 ${left.toFixed(1)} s left`);
  } else {
    tLeftEl.hidden = true;
  }
  put("t_x", dist.toFixed(2));
  put("t_speed", Math.max(0, body.data.qvel[0]).toFixed(2));
  put("t_upright", s.upright.toFixed(2));
  put("t_height", Math.max(0, s.height).toFixed(2));
  const feel = runner.feel();
  $("effL").style.width = `${Math.round(feel.leftEffort * 100)}%`;
  $("effR").style.width = `${Math.round(feel.rightEffort * 100)}%`;
  $("slipL").classList.toggle("on", feel.leftSlip);
  $("slipR").classList.toggle("on", feel.rightSlip);
  $("prog").style.width = goalX
    ? `${Math.max(0, Math.min(1, dist / goalX)) * 100}%`
    : "0%";
  const pushEl = $("push");
  const showPush =
    (!replay &&
      !(verdict && stopOnFail) &&
      finishedAt === null &&
      runner.time - lastShove < 0.5) ||
    performance.now() < pushBannerUntil;
  if (showPush)
    put(
      "push",
      performance.now() < pushBannerUntil ? pushBannerText : "Shoved",
    );
  pushEl.classList.toggle("on", showPush);

  put("scenarioLine", scenarioLine());
  const ctEl = $("courseTelemetry");
  if (activeCourse && activeCourseWorld) {
    const x = body.data.qpos[0];
    const pInfo = activeCourseWorld.pieceAt(x);
    const gInfo = activeCourseWorld.gripAt(x);
    const pieceText = pInfo
      ? `Piece ${pInfo.index + 1} of ${activeCourse.pieces.length}: ${pieceShortLabel(activeCourse.pieces[pInfo.index])}`
      : x < activeCourseWorld.startPad
        ? "Start pad"
        : "Finish pad";
    const patchText = gInfo.onPatch
      ? `, on ${gInfo.patch?.label ? gInfo.patch.label + " " : ""}patch (grip ${Number(gInfo.grip.toFixed(2))})`
      : "";
    ctEl.hidden = false;
    put("courseTelemetry", pieceText + patchText);
    courseBuilder.setRobotX(x);
  } else {
    ctEl.hidden = true;
  }
  put("headline", head);
  $("headline").dataset.tone = headTone;
  put("subline", sub);

  const far = Math.max(0, dist);
  const scale = goalX ?? Math.max(4, Math.ceil(far + 1));
  if (goalX === null) put("endLbl", `Open ground, ${scale} m`);
  const w = Math.max(0, $("trk").clientWidth - 14);
  const k = Math.max(0, Math.min(1, dist / scale));
  $("tokA").style.left = `${k * w}px`;
  $("fillA").style.width = `${k * w}px`;
  $("tokA").dataset.s =
    verdict || timedOutAt !== null ? "fell" : finishedAt !== null ? "done" : "";

  const isFinal =
    Boolean(verdict && stopOnFail) ||
    finishedAt !== null ||
    timedOutAt !== null ||
    Boolean(script && script.matched !== null);
  if (isFinal && !cache.get("announced")) {
    cache.set("announced", "1");
    $("announce").textContent = `${head}. ${sub}`;
  }
  if (!running && $("run").textContent !== runLabel()) {
    $("run").textContent = runLabel();
    $("run").dataset.on = "false";
  }
}

// ------------------------------------------------------------------ start & render loop
const courseBuilder = new CourseBuilder({
  onLoadCourse: (course) => loadCourse(course),
  onExitCourse: () => loadChallenge(challenge),
  getCurrentChallenge: () => challenge,
});
warmAi();
await loadPolicy(
  manifest.versions.find((v) => v.id === manifest.default) ??
    manifest.versions[0],
);
setView("angle");
const shared = challengeFromQuery(location.search);
if (shared) {
  unclamped = shared.unclamped;
  await loadChallenge(shared.raw);
} else {
  await loadChallenge(PRESETS["Flat ground"]);
  presetSel.value = "Flat ground";
}
(window as unknown as { __app: unknown }).__app = {
  get runner() {
    return runner;
  },
  get body() {
    return body;
  },
  get challenge() {
    return challenge;
  },
  get activeCourse() {
    return activeCourse;
  },
  get activeCourseWorld() {
    return activeCourseWorld;
  },
  get shoves() {
    return shoves;
  },
  get verdict() {
    return verdict;
  },
  get finishedAt() {
    return finishedAt;
  },
  get timedOutAt() {
    return timedOutAt;
  },
  get timeLimit() {
    return timeLimit;
  },
  get detector() {
    return detector;
  },
  get goalX() {
    return goalX;
  },
  get policy() {
    return currentPolicy;
  },
  get crashes() {
    return crashes;
  },
  get script() {
    return script;
  },
  get replay() {
    return replay;
  },
  loadCourse,
  watchCrash,
  rerunCrash,
  addCrash,
  exportText: () => exportText(crashes),
};

// Room safety tab (roomRun.ts): while it is open this page's own run is paused and it draws nothing.
let roomActive = false;
addEventListener("riglab:mode-request", (e) => {
  if (regressionRunning) e.preventDefault(); // a course re-run cannot be paused: refuse the switch
});
addEventListener("riglab:mode", (e) => {
  roomActive = (e as CustomEvent<{ mode: string }>).detail.mode === "room";
  if (roomActive) {
    setRunning(false);
    replay = null;
  }
});

let last = performance.now();
renderer.setAnimationLoop((now) => {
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
    while (k < replay.frames.length - 1 && replay.frames[k + 1].t <= elapsed)
      k++;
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
  paintUi();
  tele.draw();

  const q = body.data.qpos;
  const target = new THREE.Vector3(q[1], Math.max(q[2], 0.2), q[0]);
  if (tween) {
    const k = Math.min(1, (now - tween.t0) / 480);
    const e = 1 - Math.pow(1 - k, 3);
    const { from, to } = tween;
    let dTheta = to.theta - from.theta;
    dTheta = Math.atan2(Math.sin(dTheta), Math.cos(dTheta));
    const off = new THREE.Vector3().setFromSpherical(
      new THREE.Spherical(
        from.radius + (to.radius - from.radius) * e,
        from.phi + (to.phi - from.phi) * e,
        from.theta + dTheta * e,
      ),
    );
    camera.position.copy(target).add(off);
    if (k >= 1) tween = null;
  } else {
    camera.position.add(target.clone().sub(controls.target));
  }
  controls.target.copy(target);
  controls.update();
  sun.target.position.copy(target);
  sun.position.copy(target).add(new THREE.Vector3(2.4, 5, 3));
  renderer.render(scene, camera);
});

finishBoot();
document.documentElement.dataset.ready = "1"; // tests wait for this
