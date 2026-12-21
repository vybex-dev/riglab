// Web Worker owning MuJoCo WASM stepping, ONNX Runtime inference (WebGPU -> WebGL -> WASM),
// SharedArrayBuffer/fallback observation ring buffer production, and Three.js OffscreenCanvas rendering.
import * as THREE from "three";
import type { Challenge } from "./challenge.ts";
import { cleanChallenge, DEFAULT_CHALLENGE, LIMITS } from "./challenge.ts";
import type { Course } from "./course.ts";
import { buildCourseWorld } from "./courseWorld.ts";
import { designPilot, steer } from "./designPilot.ts";
import { FootSlipTracker } from "./courseReport.ts";
import type { CrashRecord, Frame } from "./crashLog.ts";
import { FallDetector, type Verdict } from "./fallDetector.ts";
import {
  addCourseMarkers,
  createScanOverlay,
  FOG_COLOR,
  skyTexture,
} from "./compareStage.ts";
import { sphericalToCartesian, type SphericalPose } from "./orbitCamera.ts";
import { ResilientPolicySession, type OrtSessionResult } from "./ortEp.ts";
import { PhysicsCore, resetMujocoModule, setMujocoWasmLoader } from "./physicsCore.ts";
import { PhysicsMeshView, stageTheme } from "./physicsMesh.ts";
import { PolicyRunner, type PolicySpec } from "./policyRunner.ts";
import {
  FLAG_DONE,
  FLAG_FELL,
  FLAG_FINISHED,
  FLAG_RUNNING,
  FLAG_TIMED_OUT,
  ObservationRingWriter,
} from "./ringBuffer.ts";
import type {
  AgentSimulated,
  InitReplyData,
  LoadPolicyReplyData,
  LoadWorldReplyData,
  WorkerEvent,
  WorkerMode,
  WorkerRequest,
} from "./simProtocol.ts";
import { buildWorld } from "./terrain.ts";
import { VALIDATION_INPUTS, type TestCase } from "./agentPlan.ts";
import { familyOf, type ErrorLog, type ModelInfo, type RunResult } from "./agentReport.ts";

const POLICY_DT = 0.02;
const SHOVE_DECISIONS = 5;
const SHOVE_FORCE_N = 120;
const TRACE_SECONDS = 2;
const WALL_LIMIT_MS = 120_000;

type WorkerScope = {
  postMessage(message: WorkerEvent, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (ev: MessageEvent<WorkerRequest>) => void): void;
  close(): void;
};

const workerSelf = self as unknown as WorkerScope;

const post = (ev: WorkerEvent, transfer?: Transferable[]) => {
  if (transfer && transfer.length) {
    workerSelf.postMessage(ev, transfer);
  } else {
    workerSelf.postMessage(ev);
  }
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const round = (n: number, d = 4) => Number(n.toFixed(d));
const stamp = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
const autoSeconds = (goalX: number, speed: number) => Math.min(70, 6 + (2 * goalX) / Math.max(speed, 0.2));

// ---- Binary loader with byte progress + worker-local cache
const binaryCache = new Map<string, Promise<Uint8Array>>();

function fetchBinaryWithProgress(part: "mujoco" | "ort", url: string): Promise<Uint8Array> {
  const cached = binaryCache.get(url);
  if (cached) {
    cached.then((b) => post({ type: "bootPart", part, state: "ok", loaded: b.length, total: b.length }));
    return cached;
  }
  const p = (async () => {
    post({ type: "bootPart", part, state: "on", loaded: 0, total: 0 });
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const total = Number(res.headers.get("content-length")) || 0;
    if (!res.body) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      post({ type: "bootPart", part, state: "ok", loaded: bytes.length, total: Math.max(total, bytes.length) });
      return bytes;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      post({ type: "bootPart", part, state: "on", loaded, total: Math.max(total, loaded) });
    }
    const out = new Uint8Array(loaded);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    post({ type: "bootPart", part, state: "ok", loaded, total: Math.max(total, loaded) });
    return out;
  })().catch((err) => {
    binaryCache.delete(url);
    throw err;
  });
  binaryCache.set(url, p);
  return p;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return "unavailable";
  }
}

// ---- Worker state
let initialized = false;
let disposed = false;
let baseUrl = "/";
let baseXml = "";
let spec!: PolicySpec;
let mode: WorkerMode = "challenge";

let ring!: ObservationRingWriter;
let session: ResilientPolicySession | null = null;
let lastObs: Float32Array = new Float32Array(153);

// Three.js OffscreenCanvas stage (optional if WebGL unavailable)
let renderer: THREE.WebGLRenderer | null = null;
let scene: THREE.Scene | null = null;
let camera: THREE.PerspectiveCamera | null = null;
let sun: THREE.DirectionalLight | null = null;
let idleGrid: THREE.Group | null = null;
let cameraPose: SphericalPose = { radius: 5.47, phi: 1.14, theta: -2.14 };
let viewWidth = 800;
let viewHeight = 600;
let viewDpr = 1;

// Active simulation (challenge / compare)
let core: PhysicsCore | null = null;
let meshView: PhysicsMeshView | null = null;
let scanOverlay: ReturnType<typeof createScanOverlay> | null = null;
let activeGhost: ReturnType<PhysicsMeshView["createGhost"]> | null = null;
let runner: PolicyRunner | null = null;
let detector: FallDetector | null = null;
let slipTracker: FootSlipTracker | null = null;
let torsoId = 0;

let activeChallenge: Challenge | null = null;
let activeCourse: Course | null = null;
let goalX: number | null = null;
let pilot: ReturnType<typeof designPilot> = null;
let timeLimit: number | null = null;
let maxSim: number | null = null;
let initialSpeed = 0.5;

let running = false;
let stepping = false;
let stopOnFail = true;
let rate = 1;
let owed = 0;
let steps = 0;
let shoveLeft = 0;
let activeShoveForce = SHOVE_FORCE_N;
let autoEvery = 0;
let autoForceN = SHOVE_FORCE_N;
let nextAuto = 0;
let showScan = true;

let verdict: Verdict | null = null;
let finishedAt: number | null = null;
let timedOutAt: number | null = null;
let trace: Frame[] = [];
let fullTrace: Frame[] = [];
let ghostFrames: Frame[] | null = null;

type InternalScript = {
  speedChanges: { t: number; speed_mps: number }[];
  shoves: { t: number; force_n: number }[];
  speedIdx: number;
  shoveIdx: number;
  recordTime: number;
  recordReason: string;
  matched: boolean | null;
  regression: boolean;
};
let script: InternalScript | null = null;

type InternalReplay = {
  frames: Frame[];
  startedAt: number;
  rate: number;
};
let replay: InternalReplay | null = null;

// Agent state
let agentPaused = false;
let agentStop = false;
let previewOn = true;
let previewRate = 4;
let agentBodiesBuilt = 0;

// ---- Rendering helpers
function initOffscreenStage(canvas: OffscreenCanvas, width: number, height: number, dpr: number) {
  stageTheme.floor = 0xd5dbe1;
  stageTheme.gridMajor = 0xb4bdc6;
  stageTheme.gridMinor = 0xc9d0d7;

  renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(dpr, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  scene = new THREE.Scene();
  scene.background = skyTexture();
  scene.fog = new THREE.Fog(FOG_COLOR, 9, 34);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a949e, 1.5));

  sun = new THREE.DirectionalLight(0xffffff, 2.1);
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
  sun.position.set(2.4, 5.4, 3);
  scene.add(sun, sun.target);

  camera = new THREE.PerspectiveCamera(38, 1, 0.05, 100);
  resizeStage(width, height, dpr);

  if (mode === "agent") {
    idleGrid = new THREE.Group();
    const idleFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: stageTheme.floor }),
    );
    idleFloor.receiveShadow = true;
    idleGrid.add(idleFloor);
    idleGrid.add(new THREE.GridHelper(60, 120, stageTheme.gridMajor, stageTheme.gridMinor).translateY(0.001));
    scene.add(idleGrid);
  }
}

function resizeStage(width: number, height: number, dpr: number) {
  viewWidth = Math.max(1, width);
  viewHeight = Math.max(1, height);
  viewDpr = dpr;
  if (!renderer || !camera) return;
  camera.aspect = viewWidth / viewHeight;
  camera.setViewOffset(viewWidth, viewHeight, -viewWidth * 0.07, 0, viewWidth, viewHeight);
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(viewDpr, 2));
  renderer.setSize(viewWidth, viewHeight, false);
}

function decorateBodyRoot(
  view: PhysicsMeshView,
  challenge: Challenge,
  goal: number | null,
  spawnLift: number,
  finishElevationZ = 0,
) {
  view.root.children.filter((o) => o instanceof THREE.AxesHelper).forEach((o) => o.removeFromParent());
  const before = view.root.children.length;
  addCourseMarkers(view.root, challenge, goal, spawnLift);
  if (finishElevationZ !== 0) {
    for (let i = before + 1; i < view.root.children.length; i++) {
      view.root.children[i].position.z += finishElevationZ;
    }
  }
  view.root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    m.receiveShadow = true;
    m.castShadow = !(m.geometry instanceof THREE.PlaneGeometry);
  });
  scene?.add(view.root);
}

function renderScene(qpos?: ArrayLike<number>) {
  if (!renderer || !scene || !camera || !sun) return;
  const q = qpos ?? core?.data.qpos;
  const target = q
    ? new THREE.Vector3(q[1], Math.max(q[2], 0.2), q[0])
    : new THREE.Vector3(0, 0.4, 0);
  const [ox, oy, oz] = sphericalToCartesian(cameraPose);
  camera.position.set(target.x + ox, target.y + oy, target.z + oz);
  camera.lookAt(target);
  sun.target.position.copy(target);
  sun.position.copy(target).add(new THREE.Vector3(2.4, 5, 3));
  renderer.render(scene, camera);
}

function pushRingFrame(obs?: Float32Array) {
  if (!core || !runner) return;
  const q = core.data.qpos;
  const v = core.data.qvel;
  const st = runner.status();
  const feel = runner.feel();
  let flags = 0;
  if (running) flags |= FLAG_RUNNING;
  if (verdict || finishedAt !== null || timedOutAt !== null) flags |= FLAG_DONE;
  if (verdict) flags |= FLAG_FELL;
  if (finishedAt !== null) flags |= FLAG_FINISHED;
  if (timedOutAt !== null) flags |= FLAG_TIMED_OUT;

  const fallback = ring.push({
    time: runner.time,
    x: q[0],
    y: q[1],
    z: q[2],
    vx: v[0],
    upright: st.upright,
    height: st.height,
    leftEffort: feel.leftEffort,
    rightEffort: feel.rightEffort,
    leftSlip: feel.leftSlip,
    rightSlip: feel.rightSlip,
    shoveActive: shoveLeft > 0,
    flags,
    steps,
    goalX,
    obs,
    action: runner.lastAction,
    qpos: q.subarray(0, core.model.nq),
  });
  if (fallback) {
    post({ type: "ringSlot", slot: fallback }, [fallback.buffer]);
  }
}

function syncVisuals() {
  if (meshView) {
    meshView.sync();
    if (scanOverlay && runner) scanOverlay.sync(runner.scanStarts, runner.scanHits, showScan);
    if (activeGhost && ghostFrames?.length && runner && !replay) {
      let k = 0;
      while (k < ghostFrames.length - 1 && ghostFrames[k + 1].t <= runner.time) k++;
      activeGhost.setPose(ghostFrames[k].q);
    }
  } else if (core && mode !== "agent") {
    post({
      type: "renderPose",
      qpos: Array.from(core.data.qpos.subarray(0, core.model.nq)),
      scanStarts: runner ? runner.scanStarts.slice() : undefined,
      scanHits: runner ? runner.scanHits.slice() : undefined,
    });
  }
}

function disposeWorld() {
  if (activeGhost) {
    activeGhost.dispose();
    activeGhost = null;
  }
  if (meshView) {
    meshView.dispose();
    meshView = null;
  }
  scanOverlay = null;
  if (core) {
    core.dispose();
    core = null;
  }
  runner = null;
  detector = null;
  slipTracker = null;
}

function resetSimulation(speedOverride?: number) {
  if (!core || !runner || !detector) return;
  running = false;
  verdict = null;
  finishedAt = null;
  timedOutAt = null;
  detector.reset();
  owed = 0;
  steps = 0;
  shoveLeft = 0;
  nextAuto = autoEvery;
  trace = [];
  fullTrace = [];
  if (script) {
    script.speedIdx = 0;
    script.shoveIdx = 0;
    script.matched = null;
  }
  if (speedOverride !== undefined) initialSpeed = speedOverride;
  else if (activeChallenge) initialSpeed = activeChallenge.speed_mps;

  timeLimit =
    activeCourse && goalX !== null && initialSpeed >= 0.2
      ? goalX / (0.5 * initialSpeed) + 3
      : null;

  core.data.xfrc_applied.fill(0);
  runner.reset();
  slipTracker?.reset(core.data);
  runner.command[0] = initialSpeed;
  pilot?.reset();
  if (activeGhost && ghostFrames?.length) activeGhost.setPose(ghostFrames[0].q);
  syncVisuals();
  pushRingFrame();
  renderScene();
}

const inferViaSession = async (obs: Float32Array): Promise<Float32Array> => {
  lastObs = obs;
  if (!session) throw new Error("no policy loaded");
  return session.run(obs);
};

function applyScriptTick() {
  if (!script || !runner) return;
  const t = runner.time + 1e-6;
  while (script.speedIdx < script.speedChanges.length && script.speedChanges[script.speedIdx].t <= t) {
    const v = script.speedChanges[script.speedIdx++].speed_mps;
    if (activeChallenge) activeChallenge.speed_mps = v;
    if (activeCourse) activeCourse.speed_mps = v;
    runner.command[0] = v;
    post({ type: "scriptSpeed", speed_mps: v });
  }
  while (script.shoveIdx < script.shoves.length && script.shoves[script.shoveIdx].t <= t) {
    const sh = script.shoves[script.shoveIdx++];
    shoveLeft = SHOVE_DECISIONS;
    activeShoveForce = sh.force_n || SHOVE_FORCE_N;
  }
}

async function stepCatchUp() {
  if (!core || !runner || !detector || stepping) return;
  stepping = true;
  try {
    while (running && !disposed && owed >= POLICY_DT) {
      owed -= POLICY_DT;
      if (script) applyScriptTick();
      if (autoEvery > 0 && runner.time + 1e-6 >= nextAuto) {
        shoveLeft = SHOVE_DECISIONS;
        activeShoveForce = autoForceN;
        nextAuto += autoEvery;
      }

      core.data.xfrc_applied[6 * torsoId] = shoveLeft > 0 ? activeShoveForce : 0;
      if (shoveLeft > 0) shoveLeft--;

      slipTracker?.capturePrev(core.data);
      if (pilot) {
        const c = steer(pilot, core.data.qpos);
        runner.command[0] = c.speed;
        runner.command[2] = c.turn;
      }
      await runner.decide();
      if (disposed || !core || !runner) return;
      slipTracker?.recordStep(core.model, core.data, runner.time, POLICY_DT);
      steps++;

      const qSnap = Array.from<number>(core.data.qpos.subarray(0, core.model.nq));
      trace.push({ t: runner.time, q: qSnap });
      if (steps % 2 === 0 && fullTrace.length < 3000) fullTrace.push({ t: runner.time, q: qSnap });
      while (trace.length > 1 && trace[0].t < runner.time - TRACE_SECONDS - 1e-6) trace.shift();

      const st = runner.status();
      const hadVerdict = verdict !== null;
      const hadFinish = finishedAt !== null;
      const hadTimeout = timedOutAt !== null;

      if (!verdict) {
        const cmdSpeed = activeChallenge?.speed_mps ?? runner.command[0];
        verdict = detector.check(runner.time, st.upright, st.height, pilot ? Math.min(cmdSpeed, 0.2) : cmdSpeed);
      }
      if (goalX !== null && finishedAt === null && core.data.qpos[0] >= goalX) {
        finishedAt = runner.time;
      }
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
      if (maxSim !== null && runner.time >= maxSim) {
        running = false;
      }

      if (script && !script.regression && script.matched === null) {
        if (verdict) {
          script.matched =
            verdict.reason === script.recordReason &&
            Math.abs(verdict.time - script.recordTime) < 0.05;
          post({ type: "scriptMatched", matched: script.matched });
        } else if (finishedAt !== null || runner.time > script.recordTime + 3) {
          script.matched = false;
          post({ type: "scriptMatched", matched: false });
        }
      }

      if (
        (verdict && (stopOnFail || script)) ||
        finishedAt !== null ||
        timedOutAt !== null ||
        (script && script.matched !== null) ||
        (mode === "compare" && (verdict || finishedAt !== null))
      ) {
        running = false;
        core.data.xfrc_applied.fill(0);
      }

      pushRingFrame(lastObs);

      if (!hadVerdict && verdict) {
        post({
          type: "verdict",
          verdict,
          last2s: trace.map((f) => ({ t: round(f.t), q: f.q.map(round) })),
          lastScan: runner.lastScan(),
          slipMaxMps: slipTracker?.maxInLast2s(verdict.time) ?? null,
          scriptMatched: script?.matched ?? null,
        });
      }
      if (!hadFinish && !verdict && finishedAt !== null) {
        post({ type: "finished", time: finishedAt, scriptMatched: script?.matched ?? null });
      }
      if (!hadTimeout && timedOutAt !== null) {
        post({ type: "timedOut", time: timedOutAt });
      }
      if (!running && maxSim !== null && runner.time >= maxSim && !verdict && finishedAt === null) {
        post({ type: "stopped" });
      }
    }
    syncVisuals();
  } catch (err) {
    running = false;
    post({ type: "error", message: String((err as Error)?.message ?? err) });
  } finally {
    stepping = false;
  }
}

// ---- Render / animation loop inside Worker
let lastFrameTime = performance.now();
let loopScheduled = false;

function scheduleFrame(fn: (now: number) => void) {
  if (typeof requestAnimationFrame !== "undefined") requestAnimationFrame(fn);
  else setTimeout(() => fn(performance.now()), 16);
}

function workerLoop(now: number) {
  if (disposed) {
    loopScheduled = false;
    return;
  }
  const dt = Math.min(0.1, Math.max(0, (now - lastFrameTime) / 1000));
  lastFrameTime = now;

  if (mode !== "agent") {
    if (replay && core) {
      const first = replay.frames[0].t;
      const elapsed = first + ((now - replay.startedAt) / 1000) * replay.rate;
      let k = 0;
      while (k < replay.frames.length - 1 && replay.frames[k + 1].t <= elapsed) k++;
      core.data.qpos.set(replay.frames[k].q);
      core.data.qvel.fill(0);
      core.mujoco.mj_forward(core.model, core.data);
      syncVisuals();
      pushRingFrame();
    } else if (running && !stepping && core) {
      owed = Math.min(owed + dt * rate, 0.1 * rate);
      void stepCatchUp();
    }
    renderScene();
  }

  scheduleFrame(workerLoop);
}

function ensureLoop() {
  if (loopScheduled || mode === "agent") return;
  loopScheduled = true;
  lastFrameTime = performance.now();
  scheduleFrame(workerLoop);
}

// ---- Agent helper functions
async function buildAgentCore(
  xml: string,
  prepare: Parameters<typeof PhysicsCore.fromXml>[1],
): Promise<{ core: PhysicsCore; view: PhysicsMeshView | null }> {
  agentBodiesBuilt++;
  if (agentBodiesBuilt % 1 === 0) resetMujocoModule();
  let nextCore: PhysicsCore;
  try {
    nextCore = await PhysicsCore.fromXml(xml, prepare);
  } catch (e) {
    if (!/allocate|memory|abort|out of bounds/i.test(String((e as Error)?.message ?? e))) throw e;
    resetMujocoModule();
    nextCore = await PhysicsCore.fromXml(xml, prepare);
  }
  const view = renderer && previewOn ? new PhysicsMeshView(nextCore) : null;
  return { core: nextCore, view };
}

async function runAgentValidationChecks() {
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
    if (agentStop || disposed) return;
    let ok = true;
    let detail = "cleaned and compiled";
    let errLog: Omit<ErrorLog, "id" | "created"> | undefined;
    try {
      const { challenge } = cleanChallenge(v.input);
      const bad = inRange(challenge);
      if (bad) {
        ok = false;
        detail = bad;
      } else {
        const world = buildWorld(baseXml, challenge);
        const { core: c } = await buildAgentCore(world.xml, world.finish);
        c.dispose();
        detail = `${challenge.ground} compiled`;
      }
    } catch (e) {
      ok = false;
      detail = String((e as Error)?.message ?? e);
      errLog = {
        stage: "validation",
        message: `${v.name}: ${detail}`,
        stack: (e as Error)?.stack ?? "",
        test_id: null,
        challenge: null,
        sim_time: null,
      };
      resetMujocoModule();
    }
    if (!ok && !errLog) {
      errLog = {
        stage: "validation",
        message: `${v.name}: ${detail}`,
        stack: "",
        test_id: null,
        challenge: null,
        sim_time: null,
      };
    }
    post({
      type: "agentCheck",
      status: `Software check: ${v.name}`,
      check: { id: "input-" + v.name.replace(/\W+/g, "-"), name: `Odd input: ${v.name}`, ok, detail },
      error: errLog,
    });
    await sleep(0);
  }
}

async function runAgentTestCase(
  tc: TestCase,
  wantFrames: boolean,
  policyId: string,
  modelInfo: ModelInfo | null,
): Promise<AgentSimulated> {
  const wall0 = performance.now();
  const challenge = tc.challenge;
  const initialSpd = challenge.speed_mps;
  let tcCore: PhysicsCore | null = null;
  let tcView: PhysicsMeshView | null = null;
  let tcRunner: PolicyRunner | null = null;
  let where = "build_world";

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

  try {
    const world = buildWorld(baseXml, challenge);
    where = "compile_model";
    const built = await buildAgentCore(world.xml, world.finish);
    tcCore = built.core;
    tcView = built.view;

    where = "init_policy";
    const r = new PolicyRunner(tcCore.mujoco, tcCore.model, tcCore.data, spec, inferViaSession);
    tcRunner = r;
    r.lift = world.spawnLift;
    const det = new FallDetector(tcCore.mujoco, tcCore.model, tcCore.data);
    const tid = tcCore.bodyId("torso");
    r.reset();
    let command = challenge.speed_mps;
    r.command[0] = command;
    result.goal_x = world.goalX;

    if (tcView && renderer && scene && previewOn) {
      if (idleGrid) idleGrid.visible = false;
      decorateBodyRoot(tcView, challenge, world.goalX, world.spawnLift);
      tcView.sync();
      renderScene(tcCore.data.qpos);
    }

    where = "simulate";
    const maxT =
      tc.maxSeconds > 0
        ? tc.maxSeconds
        : world.goalX !== null
          ? autoSeconds(world.goalX, challenge.speed_mps)
          : 12;
    let shoveIdx = 0;
    let speedIdx = 0;
    let scShoveLeft = 0;
    const tcTrace: Frame[] = [];
    let tcVerdict: Verdict | null = null;
    let prevTime = 0;
    let actionSq = 0;
    let lastUi = performance.now();
    let paceSim = 0;
    let paceWall = performance.now();
    let lastRender = 0;

    for (;;) {
      if (agentStop || disposed) {
        const err = new Error("stopped by the user");
        (err as Error & { stage?: string }).stage = "aborted";
        throw err;
      }
      const t = r.time + 1e-6;
      while (speedIdx < tc.speedChanges.length && tc.speedChanges[speedIdx].t <= t) {
        const c = tc.speedChanges[speedIdx++];
        command = c.speed_mps;
        r.command[0] = command;
        result.speed_changes.push({ t: c.t, speed_mps: c.speed_mps });
      }
      while (shoveIdx < tc.shoves.length && tc.shoves[shoveIdx] <= t) {
        scShoveLeft = SHOVE_DECISIONS;
        result.shoves.push(tc.shoves[shoveIdx++]);
      }
      tcCore.data.xfrc_applied[6 * tid] = scShoveLeft > 0 ? SHOVE_FORCE_N : 0;
      if (scShoveLeft > 0) scShoveLeft--;

      await r.decide();
      result.decisions++;

      const q = tcCore.data.qpos;
      if (!Number.isFinite(q[0]) || !Number.isFinite(q[1]) || !Number.isFinite(q[2]) || !Number.isFinite(q[3])) {
        const err = new Error(`the physics produced NaN at ${r.time.toFixed(2)} s`);
        (err as Error & { stage?: string }).stage = "numeric_instability";
        throw err;
      }
      if (r.time < prevTime - 1e-9) {
        const err = new Error(`MuJoCo reset itself at ${prevTime.toFixed(2)} s (unstable physics)`);
        (err as Error & { stage?: string }).stage = "physics_reset";
        throw err;
      }
      prevTime = r.time;
      const act = r.lastAction;
      let sq = 0;
      for (let i = 0; i < act.length; i++) sq += act[i] * act[i];
      if (!Number.isFinite(sq)) {
        const err = new Error(
          `a non-finite action at ${r.time.toFixed(2)} s (the model returned NaN, or the physics feeding it went NaN)`,
        );
        (err as Error & { stage?: string }).stage = "inference";
        throw err;
      }
      actionSq += sq / act.length;

      tcTrace.push({ t: r.time, q: Array.from(q.subarray(0, tcCore.model.nq)) });
      while (tcTrace.length > 1 && tcTrace[0].t < r.time - TRACE_SECONDS - 1e-6) tcTrace.shift();

      const s = r.status();
      result.min_upright = Math.min(result.min_upright, s.upright);
      result.min_height = Math.min(result.min_height, s.height);
      result.max_distance = Math.max(result.max_distance, q[0]);
      tcVerdict = det.check(r.time, s.upright, s.height, command);
      if (tcVerdict) break;
      if (world.goalX !== null && q[0] >= world.goalX) {
        result.finished_at = Number(r.time.toFixed(2));
        break;
      }
      if (r.time >= maxT) break;

      const now = performance.now();
      if (now - wall0 > WALL_LIMIT_MS) {
        const err = new Error(`one run took over ${WALL_LIMIT_MS / 1000} s of real time`);
        (err as Error & { stage?: string }).stage = "wall_timeout";
        throw err;
      }

      if (renderer && previewOn && now - lastRender >= 16) {
        if (!tcView) {
          tcView = new PhysicsMeshView(tcCore);
          decorateBodyRoot(tcView, challenge, world.goalX, world.spawnLift);
        }
        if (idleGrid) idleGrid.visible = false;
        tcView.sync();
        renderScene(q);
        lastRender = now;
      }

      if (now - lastUi > 30) {
        lastUi = now;
        post({ type: "agentProgress", timeLabel: r.time.toFixed(2) });
        if (renderer && previewOn) {
          const ahead = (r.time - paceSim) / previewRate - (now - paceWall) / 1000;
          if (ahead > 0.01) await sleep(Math.min(ahead * 1000, 100));
        }
        if (agentPaused) {
          while (agentPaused && !agentStop && !disposed) await sleep(100);
          paceSim = r.time;
          paceWall = performance.now();
        }
        await sleep(0);
      }
    }

    result.sim_time = Number(r.time.toFixed(2));
    result.end = { x: round(tcCore.data.qpos[0]), y: round(tcCore.data.qpos[1]), z: round(tcCore.data.qpos[2]) };
    result.progress = world.goalX ? round(Math.min(1, Math.max(0, result.max_distance / world.goalX))) : null;
    result.mean_forward_speed = round(result.sim_time > 0 ? tcCore.data.qpos[0] / result.sim_time : 0);
    result.action_rms = round(Math.sqrt(actionSq / Math.max(1, result.decisions)));
    result.min_height = round(result.min_height);
    result.max_distance = round(result.max_distance);
    result.min_upright = round(result.min_upright);

    if (tcVerdict) {
      result.outcome = "fall";
      result.reason = tcVerdict.reason;
      result.detail = tcVerdict.detail;
      crash = {
        schema: 1,
        id: "crash-" + stamp(),
        created: new Date().toISOString(),
        policy: { id: policyId, label: modelInfo?.name ?? policyId, file: modelInfo?.name ?? policyId },
        challenge: { ...challenge, speed_mps: initialSpd },
        speed_changes: result.speed_changes.filter((c) => c.t <= tcVerdict!.time),
        shoves: result.shoves.filter((t0) => t0 <= tcVerdict!.time).map((t0) => ({ t: t0, force_n: SHOVE_FORCE_N })),
        reason: tcVerdict.reason,
        detail: tcVerdict.detail,
        time: tcVerdict.time,
        position: { x: tcVerdict.x, y: tcVerdict.y, z: tcVerdict.z },
        last2s: wantFrames ? tcTrace.map((f) => ({ t: round(f.t), q: f.q.map((n) => round(n)) })) : [],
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
    const err = e as Error & { stage?: string };
    const stageName = err.stage ?? where;
    if (stageName === "aborted") {
      result.outcome = "error";
      result.detail = "aborted";
    } else {
      result.outcome = "error";
      result.detail = `${stageName}: ${err?.message ?? e}`;
      result.sim_time = Number((tcRunner?.time ?? 0).toFixed(2));
      error = {
        id: "err-" + stamp(),
        created: new Date().toISOString(),
        stage: stageName,
        message: String(err?.message ?? e),
        stack: err?.stack ?? "",
        test_id: tc.id,
        challenge,
        sim_time: result.sim_time,
      };
      result.error_id = error.id;
      if (
        /abort|unreachable|out of bounds|memory|RuntimeError/i.test(String(err?.message ?? e)) ||
        stageName === "physics_reset"
      ) {
        resetMujocoModule();
      }
    }
  } finally {
    try {
      tcView?.dispose();
    } catch {
      // ignore
    }
    try {
      tcCore?.dispose();
    } catch {
      resetMujocoModule();
    }
    if (idleGrid) {
      idleGrid.visible = true;
      renderScene();
    }
    result.wall_ms = Math.round(performance.now() - wall0);
  }

  return { result, crash, error };
}

// ---- Message dispatcher
async function handleRequest(msg: WorkerRequest) {
  switch (msg.type) {
    case "init": {
      baseUrl = msg.baseUrl;
      baseXml = msg.baseXml;
      spec = msg.spec;
      mode = msg.mode;
      ring = new ObservationRingWriter(msg.sharedRing, msg.shared);
      setMujocoWasmLoader(() => fetchBinaryWithProgress("mujoco", msg.mujocoWasmUrl));

      let hasWebGl = false;
      if (msg.canvas) {
        try {
          initOffscreenStage(msg.canvas, msg.width, msg.height, msg.dpr);
          hasWebGl = true;
        } catch {
          renderer = null;
          hasWebGl = false;
        }
      }
      // Start downloading MuJoCo WASM immediately so boot progress advances smoothly.
      await PhysicsCore.compile(baseXml).then((res) => {
        res.data.delete();
        res.model.delete();
      });
      initialized = true;
      ensureLoop();
      if (mode === "agent" && hasWebGl) renderScene();
      const reply: InitReplyData = { hasWebGl, offscreen: hasWebGl, shared: msg.shared };
      post({ type: "reply", id: msg.id, ok: true, data: reply });
      return;
    }

    case "loadPolicy": {
      const bytes = new Uint8Array(msg.bytes);
      const onFallback = (res: OrtSessionResult) => {
        post({
          type: "epSelected",
          backend: res.backend,
          label: res.label,
          detail: res.detail,
          ortVersion: res.ortVersion,
        });
      };
      const next = await ResilientPolicySession.create(
        bytes,
        {
          baseUrl,
          obsSize: spec.observation.total,
          actionSize: spec.action.size,
          loadWasmBinary: (url) => fetchBinaryWithProgress("ort", url),
        },
        onFallback,
      );
      const prev = session;
      session = next;
      if (prev) void prev.release();

      const info = next.info;
      post({
        type: "epSelected",
        backend: info.backend,
        label: info.label,
        detail: info.detail,
        ortVersion: info.ortVersion,
      });

      const replyData: LoadPolicyReplyData = {
        backend: info.backend,
        label: info.label,
        detail: info.detail,
        ortVersion: info.ortVersion,
      };

      if (msg.validate) {
        const input = spec.observation.total;
        const wanted = spec.action.size;
        const zero = new Float32Array(input);
        const t0 = performance.now();
        let last: Float32Array = new Float32Array(0);
        for (let i = 0; i < 30; i++) {
          const obs = i === 0 ? zero : Float32Array.from(zero, () => (Math.random() * 2 - 1) * 2);
          last = await next.run(obs);
          if (last.length !== wanted) {
            const err = new Error(`The model gives ${last.length} outputs, the robot needs ${wanted}.`);
            (err as Error & { stage?: string }).stage = "model_contract";
            throw err;
          }
          if (!last.every(Number.isFinite)) {
            const err = new Error("The model returned NaN or Infinity for a normal input.");
            (err as Error & { stage?: string }).stage = "model_contract";
            throw err;
          }
        }
        const hash = await sha256Hex(bytes);
        const ms = Number(((performance.now() - t0) / 30).toFixed(3));
        replyData.modelInfo = {
          name: msg.name,
          size_bytes: bytes.length,
          sha256: hash,
          input_name: next.session.inputNames[0],
          input_size: input,
          output_name: next.session.outputNames[0],
          output_size: last.length,
          inference_ms: ms,
        };
        replyData.policyId = "custom-" + hash.slice(0, 8);
        replyData.contractDetail = `${input} inputs -> ${last.length} outputs, all finite on 30 test inputs, ${ms} ms per call.`;
      }

      post({ type: "reply", id: msg.id, ok: true, data: replyData });
      return;
    }

    case "loadWorld": {
      if (!initialized) throw new Error("worker not initialized");
      running = false;
      replay = null;
      script = null;
      while (stepping) await sleep(2);
      disposeWorld();

      let worldGoalX: number | null = null;
      let spawnLift = 0;
      let finishZ = 0;
      let xml = "";
      let finish: Parameters<typeof PhysicsCore.fromXml>[1];

      if (msg.kind === "course") {
        const cw = buildCourseWorld(baseXml, msg.course);
        activeCourse = msg.course;
        activeChallenge = {
          ...DEFAULT_CHALLENGE,
          ground: "flat",
          speed_mps: msg.course.speed_mps,
          grip: msg.course.grip,
          seed: msg.course.seed,
          note: msg.course.name,
        };
        xml = cw.xml;
        finish = cw.finish;
        worldGoalX = cw.goalX;
        spawnLift = cw.spawnLift;
        finishZ = cw.pieces[cw.pieces.length - 1]?.z1 ?? 0;
        pilot = msg.course.blocks ? designPilot(msg.course.blocks, cw.goalX ?? cw.xEnd) : null;
      } else {
        const w = buildWorld(baseXml, msg.challenge);
        activeCourse = null;
        pilot = null;
        activeChallenge = { ...msg.challenge };
        xml = w.xml;
        finish = w.finish;
        worldGoalX = w.goalX;
        spawnLift = w.spawnLift;
      }

      const nextCore = await PhysicsCore.fromXml(xml, finish);
      if (disposed) {
        nextCore.dispose();
        return;
      }
      core = nextCore;
      if (msg.massScale !== undefined || msg.motorScale !== undefined) {
        core.setSimParams(msg.massScale ?? 1, msg.motorScale ?? 1);
      }

      if (renderer && scene) {
        meshView = new PhysicsMeshView(core);
        decorateBodyRoot(meshView, activeChallenge, worldGoalX, spawnLift, finishZ);
        scanOverlay = createScanOverlay(meshView.root);
        if (ghostFrames?.length) {
          activeGhost = meshView.createGhost();
          activeGhost.setPose(ghostFrames[0].q);
        }
      }

      runner = new PolicyRunner(core.mujoco, core.model, core.data, spec, inferViaSession);
      runner.lift = spawnLift;
      if (msg.turnRate !== undefined) runner.command[2] = msg.turnRate;
      if (msg.sensorDelaySteps !== undefined) runner.sensorDelaySteps = msg.sensorDelaySteps;
      if (msg.sensorPreset !== undefined) runner.setSensorPreset(msg.sensorPreset);
      if (msg.showScan !== undefined) showScan = msg.showScan;

      goalX = worldGoalX;
      slipTracker = activeCourse ? new FootSlipTracker(core.mujoco, core.model) : null;
      detector = new FallDetector(core.mujoco, core.model, core.data);
      torsoId = core.bodyId("torso");
      resetSimulation(activeChallenge.speed_mps);

      const data: LoadWorldReplyData = {
        goalX,
        spawnLift,
        finishZ,
        nq: core.model.nq,
        qpos: Array.from(core.data.qpos.subarray(0, core.model.nq)),
      };
      post({ type: "reply", id: msg.id, ok: true, data });
      return;
    }

    case "getFullTrace": {
      post({ type: "reply", id: msg.id, ok: true, data: fullTrace });
      return;
    }

    case "agentValidateInputs": {
      agentStop = false;
      await runAgentValidationChecks();
      post({ type: "reply", id: msg.id, ok: true });
      return;
    }

    case "agentRunCase": {
      agentStop = false;
      const sim = await runAgentTestCase(msg.tc, msg.wantFrames, msg.policyId, msg.modelInfo);
      post({ type: "reply", id: msg.id, ok: true, data: sim });
      return;
    }

    case "setRunning": {
      running = msg.running;
      if (running) {
        lastFrameTime = performance.now();
        ensureLoop();
      } else {
        core?.data.xfrc_applied.fill(0);
      }
      pushRingFrame();
      return;
    }

    case "reset": {
      resetSimulation(msg.speed);
      return;
    }

    case "setRate": {
      rate = msg.rate;
      return;
    }

    case "setCommand": {
      if (msg.speed !== undefined) {
        if (activeChallenge) activeChallenge.speed_mps = msg.speed;
        if (activeCourse) activeCourse.speed_mps = msg.speed;
        if (runner) runner.command[0] = msg.speed;
      }
      if (msg.turnRate !== undefined && runner) {
        runner.command[2] = msg.turnRate;
      }
      return;
    }

    case "setSimParams": {
      core?.setSimParams(msg.massScale, msg.motorScale);
      return;
    }

    case "setSensorDelay": {
      if (runner) runner.sensorDelaySteps = msg.steps;
      return;
    }

    case "setSensorPreset": {
      runner?.setSensorPreset(msg.preset);
      return;
    }

    case "setShowScan": {
      showScan = msg.show;
      syncVisuals();
      renderScene();
      return;
    }

    case "setStopOnFail": {
      stopOnFail = msg.stopOnFail;
      return;
    }

    case "setMaxSim": {
      maxSim = msg.maxSim;
      return;
    }

    case "setAutoShove": {
      autoEvery = msg.everyS;
      autoForceN = msg.forceN;
      const t = runner?.time ?? 0;
      nextAuto = autoEvery > 0 ? Math.ceil((t + 0.01) / autoEvery) * autoEvery : 0;
      return;
    }

    case "shove": {
      shoveLeft = msg.decisions ?? SHOVE_DECISIONS;
      activeShoveForce = msg.forceN;
      return;
    }

    case "setScript": {
      if (!msg.script) {
        script = null;
      } else {
        script = {
          speedChanges: msg.script.speedChanges,
          shoves: msg.script.shoves,
          speedIdx: 0,
          shoveIdx: 0,
          recordTime: msg.script.recordTime,
          recordReason: msg.script.recordReason,
          matched: null,
          regression: Boolean(msg.script.regression),
        };
      }
      return;
    }

    case "setReplay": {
      if (!msg.frames || !msg.frames.length) {
        replay = null;
      } else {
        replay = {
          frames: msg.frames,
          startedAt: performance.now(),
          rate: msg.rate ?? 1,
        };
        if (core) {
          core.data.qpos.set(msg.frames[0].q);
          core.data.qvel.fill(0);
          core.mujoco.mj_forward(core.model, core.data);
          syncVisuals();
          renderScene();
        }
      }
      return;
    }

    case "setGhostFrames": {
      ghostFrames = msg.frames;
      if (activeGhost) {
        activeGhost.dispose();
        activeGhost = null;
      }
      if (ghostFrames?.length && meshView) {
        activeGhost = meshView.createGhost();
        activeGhost.setPose(ghostFrames[0].q);
      }
      renderScene();
      return;
    }

    case "setCamera": {
      cameraPose = msg.pose;
      renderScene();
      return;
    }

    case "resize": {
      resizeStage(msg.width, msg.height, msg.dpr);
      renderScene();
      return;
    }

    case "setPreview": {
      previewOn = msg.on;
      previewRate = msg.rate;
      return;
    }

    case "agentPause": {
      agentPaused = msg.paused;
      return;
    }

    case "agentStop": {
      agentStop = true;
      agentPaused = false;
      return;
    }

    case "setIdleGrid": {
      if (idleGrid) {
        idleGrid.visible = true;
        renderScene();
      }
      return;
    }

    case "dispose": {
      disposed = true;
      running = false;
      agentStop = true;
      disposeWorld();
      if (idleGrid) {
        idleGrid.removeFromParent();
        idleGrid = null;
      }
      renderer?.dispose();
      renderer = null;
      if (session) {
        await session.release();
        session = null;
      }
      self.close();
      return;
    }
  }
}

// Keep a sequential queue for RPC requests that have `id` so init/loadPolicy/loadWorld don't race,
// while fire-and-forget control messages (camera, resize, pause, stop, setCommand) apply immediately.
let rpcQueue = Promise.resolve();

self.addEventListener("message", (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if ("id" in msg) {
    rpcQueue = rpcQueue.then(async () => {
      try {
        await handleRequest(msg);
      } catch (err) {
        const e = err as Error & { stage?: string };
        post({
          type: "reply",
          id: msg.id,
          ok: false,
          error: String(e?.message ?? err),
          stage: e?.stage,
        });
      }
    });
  } else {
    void handleRequest(msg);
  }
});
