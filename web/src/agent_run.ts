// Auto agent, part 2: the page that runs it. Open /agent.html while `npm run dev` is running.
//
//   1. Upload your .onnx model (the only manual step besides export).
//   2. The agent builds every challenge in agentPlan.ts, runs your model on each one with the SAME
//      physics, the SAME ground builder and the SAME fall rules as the Challenge page, and never
//      needs a slider or a button.
//   3. Every fall becomes a crash record (same format as the Challenge page), every software problem
//      becomes an error log, and a boundary search finds how hard each slider can go.
//   4. Press Export: one JSON file (see agentReport.ts) to train from.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import * as ort from "onnxruntime-web/wasm";
import { finishBoot, loadBinary } from "./boot.ts";
import { PhysicsBody, resetMujocoModule, stageTheme } from "./physicsBody.ts";
import { PolicyRunner, type PolicySpec } from "./policyRunner.ts";
import {
  DEFAULT_CHALLENGE,
  LIMITS,
  cleanChallenge,
  type Challenge,
} from "./challenge.ts";
import { buildWorld } from "./terrain.ts";
import { FallDetector, type Verdict } from "./fallDetector.ts";
import {
  REASON_TEXT,
  downloadText,
  type CrashRecord,
  type Frame,
} from "./crashLog.ts";
import { mountCloudTrain } from "./cloudTrain.ts";
import {
  BISECT_STEPS,
  BOUNDARIES,
  CATEGORIES,
  VALIDATION_INPUTS,
  boundaryChallenge,
  buildPlan,
  labelOf,
  type Boundary,
  type Category,
  type Level,
  type TestCase,
} from "./agentPlan.ts";
import {
  buildReport,
  familyOf,
  findings,
  reportText,
  summarize,
  type BoundaryFinding,
  type Check,
  type ErrorLog,
  type ModelInfo,
  type RunMeta,
  type RunResult,
} from "./agentReport.ts";
import {
  FOG_COLOR,
  VIEWS,
  VIEW_NAMES,
  addCourseMarkers,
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

// Same numbers as challenge_run.ts, so a shove here is the shove you get there.
const SHOVE_DECISIONS = 5;
const SHOVE_FORCE_N = 120;
const TRACE_SECONDS = 2;
const WALL_LIMIT_MS = 120_000; // one run may take at most this long in real time
const CHECKPOINT_KEY = "riglab.agent.checkpoint.v1";

type PolicyVersion = { id: string; label: string; file: string; card?: string };

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Give the page a turn. MessageChannel is not slowed down when the tab is in the background. */
const yieldUi = () =>
  new Promise<void>((r) => {
    const c = new MessageChannel();
    c.port1.onmessage = () => r();
    c.port2.postMessage(0);
  });
const round = (n: number, d = 4) => Number(n.toFixed(d));
const stamp = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

/** An error that remembers where in the pipeline it happened. */
class AgentError extends Error {
  stage: string;
  constructor(stage: string, message: string) {
    super(message);
    this.stage = stage;
  }
}

// ------------------------------------------------------------------ the 3D preview (optional)
const stage = $("stage");
const scene = new THREE.Scene();
scene.background = skyTexture();
scene.fog = new THREE.Fog(FOG_COLOR, 9, 34);
stageTheme.floor = 0xd5dbe1;
stageTheme.gridMajor = 0xb4bdc6;
stageTheme.gridMinor = 0xc9d0d7;
const camera = new THREE.PerspectiveCamera(38, 1, 0.05, 100);
camera.position.copy(new THREE.Vector3(0, 0.4, 0).add(VIEWS.angle));
let renderer: THREE.WebGLRenderer | null = null;
let controls: OrbitControls | null = null;
try {
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  stage.prepend(renderer.domElement);
  controls = new OrbitControls(camera, renderer.domElement);
  controls.enablePan = false;
  controls.minDistance = 1.3;
  controls.maxDistance = 9;
  controls.maxPolarAngle = Math.PI / 2 - 0.03;
  controls.target.set(0, 0.4, 0);
} catch {
  renderer = null; // no WebGL on this device: the agent works exactly the same, just without the picture
}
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
sun.position.set(2.4, 5.4, 3);
scene.add(sun, sun.target);
const idleGrid = new THREE.Group(); // shown while no run is on screen, so the stage is not blank
const idleFloor = new THREE.Mesh(
  new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2),
  new THREE.MeshStandardMaterial({ color: stageTheme.floor }),
);
idleFloor.receiveShadow = true;
idleGrid.add(idleFloor);
idleGrid.add(
  new THREE.GridHelper(
    60,
    120,
    stageTheme.gridMajor,
    stageTheme.gridMinor,
  ).translateY(0.001),
);
scene.add(idleGrid);
function fitStage() {
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  if (!renderer || !w || !h) return;
  camera.aspect = w / h;
  camera.setViewOffset(w, h, -w * 0.07, 0, w, h); // keep robot clear of the HUD card
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
}
new ResizeObserver(fitStage).observe(stage);
fitStage();

let tween: { from: THREE.Spherical; to: THREE.Spherical; t0: number } | null =
  null;
controls?.addEventListener("start", () => {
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
  if (!controls) return;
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

// ------------------------------------------------------------------ files the agent needs
const baseXml = await (await fetch(base + "models/riglab.xml")).text();
const spec = (await (
  await fetch(base + "models/policy_spec.json")
).json()) as PolicySpec;
const manifest = (await (
  await fetch(base + "models/policies.json")
).json()) as { default: string; versions: PolicyVersion[] };

// ------------------------------------------------------------------ the model under test
let session: ort.InferenceSession | null = null;
let modelInfo: ModelInfo | null = null;
let policyId = "";

const infer = async (obs: Float32Array): Promise<Float32Array> => {
  if (!session) throw new AgentError("inference", "no model is loaded");
  try {
    const out = await session.run({
      [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]),
    });
    return out[session.outputNames[0]].data as Float32Array;
  } catch (e) {
    throw new AgentError("inference", String((e as Error)?.message ?? e));
  }
};

async function sha256(bytes: Uint8Array): Promise<string> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    return [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return "unavailable";
  }
}

/** Load a model and prove it fits the robot: right input size, right output size, finite numbers. */
async function loadModel(bytes: Uint8Array, name: string): Promise<void> {
  clearRunData();
  session = null;
  modelInfo = null;
  setState("loading");
  setStatus(`Loading ${name} ...`);
  try {
    const next = await ort.InferenceSession.create(bytes, {
      executionProviders: ["wasm"],
    });
    const input = spec.observation.total;
    const wanted = spec.action.size;
    const zero = new Float32Array(input);
    const t0 = performance.now();
    let last: Float32Array = new Float32Array(0);
    for (let i = 0; i < 30; i++) {
      const obs =
        i === 0
          ? zero
          : Float32Array.from(zero, () => (Math.random() * 2 - 1) * 2);
      const out = await next.run({
        [next.inputNames[0]]: new ort.Tensor("float32", obs, [1, input]),
      });
      last = out[next.outputNames[0]].data as Float32Array;
      if (last.length !== wanted)
        throw new AgentError(
          "model_contract",
          `The model gives ${last.length} outputs, the robot needs ${wanted}.`,
        );
      if (!last.every(Number.isFinite))
        throw new AgentError(
          "model_contract",
          "The model returned NaN or Infinity for a normal input.",
        );
    }
    const hash = await sha256(bytes);
    session = next;
    policyId = "custom-" + hash.slice(0, 8);
    modelInfo = {
      name,
      size_bytes: bytes.length,
      sha256: hash,
      input_name: next.inputNames[0],
      input_size: input,
      output_name: next.outputNames[0],
      output_size: last.length,
      inference_ms: round((performance.now() - t0) / 30, 3),
    };
    checks.push({
      id: "model-contract",
      name: "Model fits the robot",
      ok: true,
      detail: `${input} inputs -> ${last.length} outputs, all finite on 30 test inputs, ${modelInfo.inference_ms} ms per call.`,
    });
    $("modelInfo").textContent =
      `${name}\n${input} inputs -> ${last.length} outputs | ${(bytes.length / 1024).toFixed(0)} KB | sha ${hash.slice(0, 10)} | ${modelInfo.inference_ms} ms per decision`;
    $("modelInfo").classList.remove("bad");
    $("stageModel").textContent = name;
    $("stageSub").textContent =
      `${input} inputs -> ${last.length} outputs · ${(bytes.length / 1024).toFixed(0)} KB · ${modelInfo.inference_ms} ms/decision`;
    setState("ready");
    setStatus("Model is OK. Ready.");
    refreshPlanInfo();
    if ($<HTMLInputElement>("autostart").checked) void startAgent();
  } catch (e) {
    const stageName = e instanceof AgentError ? e.stage : "model_load";
    const message = String((e as Error)?.message ?? e);
    logError({
      stage: stageName,
      message,
      stack: (e as Error)?.stack ?? "",
      test_id: null,
      challenge: null,
      sim_time: null,
    });
    checks.push({
      id: "model-contract",
      name: "Model fits the robot",
      ok: false,
      detail: message,
    });
    $("modelInfo").textContent = `${name}\nCannot use this model: ${message}`;
    $("modelInfo").classList.add("bad");
    $("stageModel").textContent = name;
    $("stageSub").textContent = message;
    setState("idle");
    setStatus(
      "This model cannot be tested. See the error log on the right; you can still export it.",
    );
    $<HTMLButtonElement>("export").disabled = false;
    renderSummary();
  }
}

// ------------------------------------------------------------------ everything the agent collects
let results: RunResult[] = [];
let crashes: CrashRecord[] = [];
let errors: ErrorLog[] = [];
let checks: Check[] = [];
let limits: BoundaryFinding[] = [];
let meta: RunMeta | null = null;

function clearRunData() {
  results = [];
  crashes = [];
  errors = [];
  checks = [];
  limits = [];
  meta = null;
  $("results").replaceChildren();
  $("errors").replaceChildren();
  setProgress(0, 0);
  renderSummary();
  $<HTMLButtonElement>("export").disabled = true;
}

function logError(e: Omit<ErrorLog, "id" | "created">): ErrorLog {
  const log: ErrorLog = {
    id: "err-" + stamp(),
    created: new Date().toISOString(),
    ...e,
  };
  errors.push(log);
  const row = document.createElement("div");
  row.className = "r error";
  row.textContent = `${log.stage}: ${log.message.slice(0, 160)}${log.test_id ? `  (${log.test_id})` : ""}`;
  $("errors").prepend(row);
  return log;
}

// Anything the page itself fails to catch is logged too, so a crash is never silent.
addEventListener("error", (ev) => {
  logError({
    stage: "page",
    message: ev.message || "script error",
    stack: ev.error?.stack ?? "",
    test_id: currentTestId,
    challenge: null,
    sim_time: null,
  });
});
addEventListener("unhandledrejection", (ev) => {
  const r = ev.reason as Error | undefined;
  logError({
    stage: "page",
    message: String(r?.message ?? ev.reason),
    stack: r?.stack ?? "",
    test_id: currentTestId,
    challenge: null,
    sim_time: null,
  });
});

// ------------------------------------------------------------------ state of the agent
type State =
  | "idle"
  | "loading"
  | "ready"
  | "running"
  | "paused"
  | "done"
  | "stopped";
let state: State = "idle";
let stopRequested = false;
let paused = false;
let currentTestId: string | null = null;
let live: { body: PhysicsBody; runner: PolicyRunner } | null = null;
let previewOn = true;
let previewRate = 4;
let paceSim = 0;
let paceWall = performance.now();

function setState(s: State) {
  state = s;
  const running = s === "running" || s === "paused";
  const startBtn = $<HTMLButtonElement>("start");
  startBtn.disabled = !(s === "ready" || s === "done" || s === "stopped");
  startBtn.dataset.on = String(s === "running");
  $<HTMLButtonElement>("pause").disabled = !running;
  $<HTMLButtonElement>("pause").textContent =
    s === "paused" ? "Resume" : "Pause";
  $<HTMLButtonElement>("stop").disabled = !running;
  for (const id of ["modelFile", "bundled", "loadBundled", "level"])
    $<HTMLInputElement>(id).disabled = running || s === "loading";
  document
    .querySelectorAll<HTMLInputElement>("#cats input")
    .forEach((i) => (i.disabled = running));
  $<HTMLInputElement>("boundary").disabled = running;
  $<HTMLInputElement>("frames").disabled = running;
  $("hud").dataset.tone =
    s === "running"
      ? "run"
      : s === "done"
        ? "done"
        : s === "stopped"
          ? "fell"
          : "idle";
  const pill = $("pillState");
  const pillMap: Record<State, [string, string]> = {
    idle: ["Idle", ""],
    loading: ["Loading", "live"],
    ready: ["Ready", ""],
    running: ["Running", "live"],
    paused: ["Paused", "live"],
    done: ["Done", "win"],
    stopped: ["Stopped", "lose"],
  };
  pill.textContent = pillMap[s][0];
  pill.dataset.tone = pillMap[s][1];
}
function setStatus(text: string, cls = "") {
  $("status").textContent = text;
  $("status").className = cls;
}

// ------------------------------------------------------------------ one run
type Simulated = {
  result: RunResult;
  crash: CrashRecord | null;
  error: ErrorLog | null;
};

const autoSeconds = (goalX: number, speed: number) =>
  Math.min(70, 6 + (2 * goalX) / Math.max(speed, 0.2));

// MuJoCo lives in WebAssembly memory that never shrinks, and for a few razor-edge cases (a robot that
// hesitates at a step edge) the heap layout decides between "steps off" and "stuck". So every run gets
// its OWN fresh MuJoCo, the way the Challenge page builds one per ground. That makes the report repeat
// exactly (same model, same file) and stops the memory from filling up over hundreds of runs.
// If a build still fails for lack of memory it starts a fresh one and tries once more.
const RECYCLE_EVERY = 1;
let bodiesBuilt = 0;
async function buildBody(
  xml: string,
  prepare: Parameters<typeof PhysicsBody.fromXml>[1],
): Promise<PhysicsBody> {
  if (++bodiesBuilt % RECYCLE_EVERY === 0) resetMujocoModule();
  try {
    return await PhysicsBody.fromXml(xml, prepare);
  } catch (e) {
    if (
      !/allocate|memory|abort|out of bounds/i.test(
        String((e as Error)?.message ?? e),
      )
    )
      throw e;
    resetMujocoModule();
    return await PhysicsBody.fromXml(xml, prepare);
  }
}

/** Run ONE challenge from start to verdict. Never throws: a problem becomes an error log. */
async function simulate(tc: TestCase): Promise<Simulated> {
  const wall0 = performance.now();
  const challenge = tc.challenge;
  const initialSpeed = challenge.speed_mps;
  let body: PhysicsBody | null = null;
  let where = "build_world";
  currentTestId = tc.id;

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
    const world = buildWorld(baseXml, challenge);
    where = "compile_model";
    body = await buildBody(world.xml, world.finish);
    where = "init_policy";
    const runner = new PolicyRunner(
      body.mujoco,
      body.model,
      body.data,
      spec,
      infer,
    );
    runnerRef = runner;
    runner.lift = world.spawnLift;
    const detector = new FallDetector(body.mujoco, body.model, body.data);
    const torsoId = body.bodyId("torso");
    runner.reset();
    let command = challenge.speed_mps;
    runner.command[0] = command;
    result.goal_x = world.goalX;
    if (renderer && previewOn) {
      body.root.children
        .filter((o) => o instanceof THREE.AxesHelper)
        .forEach((o) => o.removeFromParent());
      addCourseMarkers(body.root, challenge, world.goalX, world.spawnLift);
      body.root.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh) return;
        m.receiveShadow = true;
        m.castShadow = !(m.geometry instanceof THREE.PlaneGeometry);
      });
      body.redraw();
      scene.add(body.root);
      idleGrid.visible = false;
    }
    live = { body, runner };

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
    paceSim = 0;
    paceWall = performance.now();

    for (;;) {
      if (stopRequested) throw new AgentError("aborted", "stopped by the user");
      // Scripted events, the same rule the Challenge page uses when it re-runs a crash.
      const t = runner.time + 1e-6;
      while (
        speedIdx < tc.speedChanges.length &&
        tc.speedChanges[speedIdx].t <= t
      ) {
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

      // Software checks that a fall detector would never notice.
      const q = body.data.qpos;
      if (
        !Number.isFinite(q[0]) ||
        !Number.isFinite(q[1]) ||
        !Number.isFinite(q[2]) ||
        !Number.isFinite(q[3])
      )
        throw new AgentError(
          "numeric_instability",
          `the physics produced NaN at ${runner.time.toFixed(2)} s`,
        );
      if (runner.time < prevTime - 1e-9)
        throw new AgentError(
          "physics_reset",
          `MuJoCo reset itself at ${prevTime.toFixed(2)} s (unstable physics)`,
        );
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
      while (
        trace.length > 1 &&
        trace[0].t < runner.time - TRACE_SECONDS - 1e-6
      )
        trace.shift();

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
        throw new AgentError(
          "wall_timeout",
          `one run took over ${WALL_LIMIT_MS / 1000} s of real time`,
        );
      if (now - lastUi > 30) {
        lastUi = now;
        $("t_time").textContent = runner.time.toFixed(2);
        // 3D preview: pace the simulation to the selected playback speed.
        if (renderer && previewOn) {
          const ahead =
            (runner.time - paceSim) / previewRate - (now - paceWall) / 1000;
          if (ahead > 0.01) await sleep(Math.min(ahead * 1000, 100));
        }
        if (paused) {
          while (paused && !stopRequested) await sleep(100);
          paceSim = runner.time;
          paceWall = performance.now();
        }
        await yieldUi();
      }
    }

    // ---- verdict
    result.sim_time = Number(runner.time.toFixed(2));
    result.end = {
      x: round(body.data.qpos[0]),
      y: round(body.data.qpos[1]),
      z: round(body.data.qpos[2]),
    };
    result.progress = world.goalX
      ? round(Math.min(1, Math.max(0, result.max_distance / world.goalX)))
      : null;
    result.mean_forward_speed = round(
      result.sim_time > 0 ? body.data.qpos[0] / result.sim_time : 0,
    );
    result.action_rms = round(
      Math.sqrt(actionSq / Math.max(1, result.decisions)),
    );
    result.min_height = round(result.min_height);
    result.max_distance = round(result.max_distance);
    result.min_upright = round(result.min_upright);
    if (verdict) {
      result.outcome = "fall";
      result.reason = verdict.reason;
      result.detail = verdict.detail;
      crash = {
        schema: 1,
        id: "crash-" + stamp(),
        created: new Date().toISOString(),
        policy: {
          id: policyId,
          label: modelInfo?.name ?? policyId,
          file: modelInfo?.name ?? policyId,
        },
        challenge: { ...challenge, speed_mps: initialSpeed },
        speed_changes: result.speed_changes.filter((c) => c.t <= verdict!.time),
        shoves: result.shoves
          .filter((t0) => t0 <= verdict!.time)
          .map((t0) => ({ t: t0, force_n: SHOVE_FORCE_N })),
        reason: verdict.reason,
        detail: verdict.detail,
        time: verdict.time,
        position: { x: verdict.x, y: verdict.y, z: verdict.z },
        last2s: $<HTMLInputElement>("frames").checked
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
      error = logError({
        stage: stageName,
        message: String(err?.message ?? e),
        stack: err?.stack ?? "",
        test_id: tc.id,
        challenge,
        sim_time: result.sim_time,
      });
      result.error_id = error.id;
      // A wasm crash can leave the shared MuJoCo unusable. A fresh copy is cheap insurance.
      if (
        /abort|unreachable|out of bounds|memory|RuntimeError/i.test(
          String(err?.message ?? e),
        ) ||
        stageName === "physics_reset"
      )
        resetMujocoModule();
    }
  } finally {
    live = null;
    idleGrid.visible = true;
    try {
      body?.dispose();
    } catch (e) {
      logError({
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
    currentTestId = null;
  }
  return { result, crash, error };
}

// ------------------------------------------------------------------ the agent itself
const counts = { pass: 0, fall: 0, timeout: 0, error: 0 };
let plannedTotal = 0;
let startedAt = 0;
let lastSpeedup = 0;

function record(sim: Simulated): void {
  const { result, crash } = sim;
  results.push(result);
  if (crash) crashes.push(crash);
  counts[result.outcome]++;
  lastSpeedup =
    result.wall_ms > 0 ? result.sim_time / (result.wall_ms / 1000) : 0;

  const row = document.createElement("div");
  row.className = `r ${result.outcome}`;
  const tag = document.createElement("b");
  tag.textContent =
    result.outcome === "fall"
      ? "FALL"
      : result.outcome === "timeout"
        ? "SLOW"
        : result.outcome === "error"
          ? "ERROR"
          : "PASS";
  const text = document.createElement("span");
  text.textContent = ` ${result.label}`;
  const why = document.createElement("small");
  why.textContent =
    result.outcome === "pass"
      ? result.detail
      : result.reason
        ? `${REASON_TEXT[result.reason]} at ${result.sim_time} s, x = ${result.end.x} m`
        : result.detail;
  row.append(tag, text, why);
  const list = $("results");
  list.prepend(row);
  while (list.childElementCount > 300) list.lastElementChild?.remove();

  updateTelemetry();
  if (results.length % 10 === 0) saveCheckpoint(false);
  if (results.length % 5 === 0) renderSummary();
}

function updateTelemetry() {
  const done = results.length;
  $("t_done").textContent = `${done} / ${plannedTotal}`;
  $("t_pass").textContent = String(counts.pass);
  $("t_fall").textContent = String(counts.fall);
  $("t_slow").textContent = String(counts.timeout);
  $("t_err").textContent = String(counts.error);
  $("t_speedup").textContent = lastSpeedup ? `${lastSpeedup.toFixed(0)}x` : "-";
  setProgress(done, plannedTotal);
  const elapsed = (performance.now() - startedAt) / 1000;
  const eta =
    done > 3 && plannedTotal > done
      ? (elapsed / done) * (plannedTotal - done)
      : null;
  $("t_eta").textContent =
    eta === null
      ? "-"
      : eta > 90
        ? `${Math.round(eta / 60)} min`
        : `${Math.round(eta)} s`;
}
function setProgress(done: number, total: number) {
  $("barFill").style.width = total
    ? `${Math.min(100, (100 * done) / total).toFixed(1)}%`
    : "0%";
}

/** Run one test through the whole pipeline: simulate, store, show. Returns false if the user stopped. */
async function execute(tc: TestCase, phase: string): Promise<Simulated | null> {
  while (paused && !stopRequested) await sleep(100);
  if (stopRequested) return null;
  setStatus(`${phase}: ${tc.label}`);
  const sim = await simulate(tc);
  if (stopRequested && sim.result.detail === "aborted") return null;
  record(sim);
  return sim;
}

/** Strange inputs through cleanChallenge, then the ground through MuJoCo. */
async function runValidation() {
  const inRange = (c: Challenge): string | null => {
    const within = (
      name: string,
      v: number,
      [lo, hi]: readonly [number, number],
    ) =>
      Number.isFinite(v) && v >= lo && v <= hi
        ? null
        : `${name}=${v} outside ${lo}..${hi}`;
    return (
      within("rise_cm", c.rise_cm, LIMITS.rise_cm) ??
      within("tread_cm", c.tread_cm, LIMITS.tread_cm) ??
      within("steps", c.steps, LIMITS.steps) ??
      within(
        "slope_deg",
        c.slope_deg,
        c.ground === "mountain" ? LIMITS.mountain_slope_deg : LIMITS.slope_deg,
      ) ??
      within("rough_cm", c.rough_cm, LIMITS.rough_cm) ??
      within("grip", c.grip, LIMITS.grip) ??
      within("speed_mps", c.speed_mps, LIMITS.speed_mps) ??
      (Number.isInteger(c.steps)
        ? null
        : `steps=${c.steps} is not a whole number`) ??
      (Number.isInteger(c.seed) && c.seed >= 0
        ? null
        : `seed=${c.seed} is not a whole number >= 0`) ??
      (c.note.length <= 200 ? null : "note is longer than 200 characters")
    );
  };
  for (const v of VALIDATION_INPUTS) {
    if (stopRequested) return;
    setStatus(`Software check: ${v.name}`);
    let ok = true;
    let detail = "cleaned and compiled";
    try {
      const { challenge } = cleanChallenge(v.input);
      const bad = inRange(challenge);
      if (bad) {
        ok = false;
        detail = bad;
      } else {
        const world = buildWorld(baseXml, challenge);
        const body = await buildBody(world.xml, world.finish);
        body.dispose();
        detail = `${challenge.ground} compiled`;
      }
    } catch (e) {
      ok = false;
      detail = String((e as Error)?.message ?? e);
      logError({
        stage: "validation",
        message: `${v.name}: ${detail}`,
        stack: (e as Error)?.stack ?? "",
        test_id: null,
        challenge: null,
        sim_time: null,
      });
      resetMujocoModule();
    }
    checks.push({
      id: "input-" + v.name.replace(/\W+/g, "-"),
      name: `Odd input: ${v.name}`,
      ok,
      detail,
    });
    if (!ok)
      logError({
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

/** The same challenge twice must give the same walk. A model with hidden state or a random sampler fails this. */
async function runDeterminism() {
  const tc: TestCase = {
    id: "determinism",
    category: "flat",
    label: "determinism",
    shoves: [],
    speedChanges: [],
    maxSeconds: 3,
    expect: "survive",
    challenge: {
      ...DEFAULT_CHALLENGE,
      ground: "flat",
      speed_mps: 0.5,
      note: "agent determinism",
    },
  };
  setStatus("Software check: same input, same walk");
  const a = await simulate(tc);
  const b = await simulate(tc);
  const ok =
    a.result.outcome !== "error" &&
    b.result.outcome !== "error" &&
    Math.abs(a.result.end.x - b.result.end.x) < 1e-6 &&
    Math.abs(a.result.end.z - b.result.end.z) < 1e-6;
  checks.push({
    id: "determinism",
    name: "Same input gives the same walk",
    ok,
    detail: ok
      ? `both runs ended at x = ${a.result.end.x} m`
      : `run 1 ended at x = ${a.result.end.x}, run 2 at x = ${b.result.end.x}. The model is not deterministic.`,
  });
}

/** Turn one slider up until the model fails, and report where. */
async function boundarySearch(
  b: Boundary,
  steps: number,
): Promise<BoundaryFinding> {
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
    const sim = await execute(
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
    );
    if (!sim) return null;
    sim.result.category = "boundary";
    f.runs++;
    return sim.result.outcome === "pass"
      ? true
      : sim.result.outcome === "error"
        ? null
        : false;
  };
  const hardOk = await test(b.hard);
  if (hardOk === null)
    return { ...f, status: "error", note: "a run errored or was stopped" };
  if (hardOk)
    return {
      ...f,
      status: "passes_whole_range",
      passes_up_to: b.hard,
      fails_from: null,
      note: `passes the hardest value in the trained range (${b.hard} ${b.unit})`,
    };
  const easyOk = await test(b.easy);
  if (easyOk === null)
    return { ...f, status: "error", note: "a run errored or was stopped" };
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
      return {
        ...f,
        status: "error",
        passes_up_to: good,
        fails_from: bad,
        note: "a run errored or was stopped",
      };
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

async function startAgent() {
  if (!session || !modelInfo || state === "running") return;
  const level = $<HTMLSelectElement>("level").value as Level;
  const cats = selectedCategories();
  const plan = buildPlan(level, cats);
  const doBoundary = $<HTMLInputElement>("boundary").checked;
  const keepChecks = checks.filter((c) => c.id === "model-contract");

  results = [];
  crashes = [];
  limits = [];
  checks = keepChecks;
  errors = errors.filter(
    (e) => e.stage === "model_load" || e.stage === "model_contract",
  );
  counts.pass = counts.fall = counts.timeout = counts.error = 0;
  $("results").replaceChildren();
  $("errors").replaceChildren();
  plannedTotal = plan.length;
  stopRequested = false;
  paused = false;
  startedAt = performance.now();
  meta = {
    level,
    categories: cats,
    boundary_search: doBoundary,
    include_frames: $<HTMLInputElement>("frames").checked,
    started: new Date().toISOString(),
    finished: null,
    wall_seconds: 0,
    tests_planned: plan.length,
    stopped_early: false,
  };
  previewOn = $<HTMLInputElement>("preview").checked && renderer !== null;
  setState("running");
  cloudTrain.runStarted();
  updateTelemetry();
  renderSummary();
  saveCheckpoint(false);

  try {
    await runValidation();
    if (!stopRequested) await runDeterminism();
    for (const tc of plan) {
      if (!(await execute(tc, `Test ${results.length + 1}/${plan.length}`)))
        break;
    }
    if (doBoundary && !stopRequested) {
      const steps = BISECT_STEPS[level];
      for (const b of BOUNDARIES) {
        if (stopRequested) break;
        const found = await boundarySearch(b, steps);
        limits.push(found);
        plannedTotal = results.length; // the boundary runs are not part of the planned count
        updateTelemetry();
        renderSummary();
      }
    }
  } catch (e) {
    // Last line of defence: the agent itself must never die silently.
    logError({
      stage: "agent",
      message: String((e as Error)?.message ?? e),
      stack: (e as Error)?.stack ?? "",
      test_id: currentTestId,
      challenge: null,
      sim_time: null,
    });
  }

  const stopped = stopRequested;
  meta.finished = new Date().toISOString();
  meta.wall_seconds = round((performance.now() - startedAt) / 1000, 1);
  meta.stopped_early = stopped;
  plannedTotal = Math.max(plannedTotal, results.length);
  updateTelemetry();
  setState(stopped ? "stopped" : "done");
  setStatus(
    stopped
      ? `Stopped. ${results.length} runs saved. You can export what was done.`
      : `Finished ${results.length} runs in ${meta.wall_seconds} s. Press Export.`,
    stopped ? "" : "done",
  );
  $<HTMLButtonElement>("export").disabled = false;
  renderSummary();
  saveCheckpoint(true);
  cloudTrain.runFinished(crashes.length);
}

// ------------------------------------------------------------------ the summary on the right
function renderSummary() {
  const box = $("summary");
  box.replaceChildren();
  const add = (cls: string, text: string) => {
    const d = document.createElement("div");
    d.className = cls;
    d.textContent = text;
    box.append(d);
  };
  if (!results.length && !checks.length)
    return add("hint", "Nothing yet. Upload a model.");
  const bad = checks.filter((c) => !c.ok);
  if (checks.length)
    add(
      bad.length ? "line bad" : "line",
      bad.length
        ? `${bad.length} of ${checks.length} software checks failed: ${bad.map((c) => c.name).join("; ")}`
        : `${checks.length} software checks passed`,
    );
  if (results.length) {
    const s = summarize(results, errors);
    add("big", `${Math.round((s.pass_rate ?? 0) * 100)}% passed`);
    for (const [fam, t] of Object.entries(s.families))
      add(
        "line",
        `${fam.padEnd(12, " ")} ${t.pass}/${t.n - t.error}${t.fall ? `  ${t.fall} fell` : ""}${t.timeout ? `  ${t.timeout} slow` : ""}`,
      );
    // Robustness map: live pass/fall grid per ground family
    const map = document.createElement("div");
    map.className = "rmap";
    map.title = "Robustness map: green = pass, red = fall, amber = too slow";
    const byFam = new Map<string, RunResult[]>();
    for (const r of results) {
      const list = byFam.get(r.family) ?? [];
      list.push(r);
      byFam.set(r.family, list);
    }
    for (const [fam, list] of byFam) {
      const row = document.createElement("div");
      row.className = "rmap-row";
      const lbl = document.createElement("span");
      lbl.className = "rmap-lbl";
      lbl.textContent = fam.replace("_", " ");
      const cells = document.createElement("div");
      cells.className = "rmap-cells";
      for (const r of list) {
        const dot = document.createElement("i");
        dot.dataset.o = r.outcome;
        dot.title = `${r.label}: ${r.outcome}`;
        cells.append(dot);
      }
      row.append(lbl, cells);
      map.append(row);
    }
    box.append(map);
  }
  for (const l of limits) {
    const text =
      l.status === "limit_found"
        ? `${l.id}: ok up to ${l.passes_up_to}, fails from ${l.fails_from} ${l.unit}`
        : l.status === "passes_whole_range"
          ? `${l.id}: ok to ${l.passes_up_to} ${l.unit}`
          : l.status === "fails_everywhere"
            ? `${l.id}: fails even at ${l.fails_from} ${l.unit}`
            : `${l.id}: could not finish`;
    add(
      l.status === "limit_found" || l.status === "fails_everywhere"
        ? "line warn"
        : "line",
      text,
    );
  }
}

// ------------------------------------------------------------------ export
$("export").onclick = () => {
  if (!modelInfo && !errors.length) return;
  const info: ModelInfo = modelInfo ?? {
    name: "(model did not load)",
    size_bytes: 0,
    sha256: "",
    input_name: "",
    input_size: 0,
    output_name: "",
    output_size: 0,
    inference_ms: 0,
  };
  const m: RunMeta = meta ?? {
    level: "-",
    categories: [],
    boundary_search: false,
    include_frames: false,
    started: new Date().toISOString(),
    finished: null,
    wall_seconds: 0,
    tests_planned: 0,
    stopped_early: true,
  };
  const report = buildReport({
    model: info,
    meta: m,
    results,
    crashes,
    errors,
    checks,
    limits,
    env: {
      user_agent: navigator.userAgent,
      mujoco: spec
        ? ((spec as unknown as { mujoco_version?: string }).mujoco_version ??
          "")
        : "",
      ort: String(
        (ort.env as unknown as { versions?: { common?: string } }).versions
          ?.common ?? "",
      ),
    },
  });
  const safe =
    info.name
      .replace(/\.onnx$/i, "")
      .replace(/[^\p{L}\p{N}._-]+/gu, "_")
      .slice(0, 40) || "model";
  downloadText(
    `riglab_agent_${safe}_${new Date().toISOString().slice(0, 10)}.json`,
    reportText(report),
  );
};

// ------------------------------------------------------------------ a crash of the whole tab leaves a trace
function saveCheckpoint(finished: boolean) {
  try {
    localStorage.setItem(
      CHECKPOINT_KEY,
      JSON.stringify({
        saved: new Date().toISOString(),
        finished,
        model: modelInfo,
        meta,
        results,
        errors,
        checks,
        limits,
        crash_count: crashes.length,
      }),
    );
  } catch {
    // storage full or blocked: the agent keeps working, only the safety copy is lost
  }
}
function offerRecovery() {
  try {
    const raw = localStorage.getItem(CHECKPOINT_KEY);
    if (!raw) return;
    const cp = JSON.parse(raw) as {
      saved: string;
      finished: boolean;
      model: ModelInfo | null;
      meta: RunMeta | null;
      results: RunResult[];
      errors: ErrorLog[];
      checks: Check[];
      limits: BoundaryFinding[];
    };
    if (cp.finished || !cp.results?.length) return;
    const bar = $("recover");
    bar.classList.remove("hidden");
    $("recoverText").textContent =
      `The last agent run (${new Date(cp.saved).toLocaleString()}) did not finish: ${cp.results.length} runs were saved before the page stopped. This can happen if the tab crashed or was closed.`;
    $("recoverDownload").onclick = () => {
      const report = buildReport({
        model: cp.model ?? {
          name: "(unknown)",
          size_bytes: 0,
          sha256: "",
          input_name: "",
          input_size: 0,
          output_name: "",
          output_size: 0,
          inference_ms: 0,
        },
        meta: { ...(cp.meta as RunMeta), stopped_early: true },
        results: cp.results,
        crashes: [],
        errors: [
          ...cp.errors,
          {
            id: "err-recovered",
            created: cp.saved,
            stage: "page",
            message:
              "the previous run stopped without finishing (tab closed or crashed)",
            stack: "",
            test_id: null,
            challenge: null,
            sim_time: null,
          },
        ],
        checks: cp.checks,
        limits: cp.limits,
        env: { user_agent: navigator.userAgent, mujoco: "", ort: "" },
      });
      downloadText(
        `riglab_agent_partial_${cp.saved.slice(0, 10)}.json`,
        reportText(report),
      );
    };
    $("recoverDismiss").onclick = () => {
      bar.classList.add("hidden");
      try {
        localStorage.removeItem(CHECKPOINT_KEY);
      } catch {
        /* nothing to do */
      }
    };
  } catch {
    /* damaged checkpoint: ignore */
  }
}

// ------------------------------------------------------------------ the controls on the page
function selectedCategories(): Category[] {
  return [...document.querySelectorAll<HTMLInputElement>("#cats input")]
    .filter((i) => i.checked)
    .map((i) => i.value as Category);
}
function refreshPlanInfo() {
  const level = $<HTMLSelectElement>("level").value as Level;
  const n = buildPlan(level, selectedCategories()).length;
  const extra = $<HTMLInputElement>("boundary").checked
    ? ` + up to ${BOUNDARIES.length * (BISECT_STEPS[level] + 2)} boundary-search runs`
    : "";
  $("planInfo").textContent =
    `${n} runs${extra}, plus ${VALIDATION_INPUTS.length + 2} software checks.`;
}

const catBox = $("cats");
for (const c of CATEGORIES) {
  const label = document.createElement("label");
  label.className = "check";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.value = c.id;
  input.checked = true;
  input.onchange = refreshPlanInfo;
  const text = document.createElement("span");
  text.textContent = c.label;
  const hint = document.createElement("small");
  hint.textContent = c.hint;
  label.append(input, text, hint);
  catBox.append(label);
}
$<HTMLSelectElement>("level").onchange = refreshPlanInfo;
$<HTMLInputElement>("boundary").onchange = refreshPlanInfo;
$<HTMLInputElement>("preview").onchange = (e) => {
  previewOn = (e.target as HTMLInputElement).checked && renderer !== null;
  document
    .querySelectorAll<HTMLButtonElement>("#rateGrp button")
    .forEach((b) => (b.disabled = !previewOn));
};
if (!renderer) {
  $<HTMLInputElement>("preview").checked = false;
  $<HTMLInputElement>("preview").disabled = true;
  $("previewNote").textContent = "(no WebGL on this device)";
  previewOn = false;
  document
    .querySelectorAll<HTMLButtonElement>(
      "#viewGrp button, #rateGrp button, #zoomIn, #zoomOut",
    )
    .forEach((b) => (b.disabled = true));
}

function setRate(r: number) {
  previewRate = r;
  paceSim = live?.runner.time ?? 0;
  paceWall = performance.now();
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
  renderer?.domElement.dispatchEvent(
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
    if (state === "running" || state === "paused") $("pause").click();
    else $("start").click();
  } else if (k === "+" || k === "=") zoom(-1);
  else if (k === "-") zoom(1);
  else if (/^[1-5]$/.test(k)) setView(VIEW_NAMES[Number(k) - 1]);
});

const bundled = $<HTMLSelectElement>("bundled");
bundled.add(new Option("Or try a bundled model", ""));
manifest.versions.forEach((v) => bundled.add(new Option(v.label, v.id)));
$("loadBundled").onclick = async () => {
  const v = manifest.versions.find((x) => x.id === bundled.value);
  if (!v) return;
  const bytes = await loadBinary("policy", base + "models/policies/" + v.file);
  await loadModel(bytes, v.file);
};
$<HTMLInputElement>("modelFile").onchange = async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  await loadModel(new Uint8Array(await file.arrayBuffer()), file.name);
};
// Drop a file anywhere on the stage.
stage.addEventListener("dragover", (e) => e.preventDefault());
stage.addEventListener("drop", async (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (file && state !== "running")
    await loadModel(new Uint8Array(await file.arrayBuffer()), file.name);
});

$("start").onclick = () => void startAgent();
$("pause").onclick = () => {
  paused = !paused;
  setState(paused ? "paused" : "running");
  if (paused) setStatus("Paused. The current run waits where it is.");
};
$("stop").onclick = () => {
  stopRequested = true;
  paused = false;
  setStatus("Stopping ...");
};

// ------------------------------------------------------------------ frame loop (only draws what is needed)
// Drawing must never slow the agent down. If a frame is expensive (software rendering, a weak GPU), the
// loop skips frames so that drawing takes at most about a third of the time.
let renderCost = 0;
let lastRenderEnd = 0;
renderer?.setAnimationLoop((now) => {
  if (!renderer || !controls) return;
  if (live && !previewOn) return; // preview off while running: leave the GPU alone
  if (now - lastRenderEnd < renderCost * 2) return;
  const t0 = performance.now();
  const q = live?.body.data.qpos;
  const target = q
    ? new THREE.Vector3(q[1], Math.max(q[2], 0.2), q[0])
    : controls.target.clone();
  if (live) live.body.redraw();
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
  } else if (live) {
    camera.position.add(target.clone().sub(controls.target));
  }
  controls.target.copy(target);
  sun.target.position.copy(target);
  sun.position.copy(target).add(new THREE.Vector3(2.4, 5, 3));
  controls.update();
  renderer.render(scene, camera);
  lastRenderEnd = performance.now();
  renderCost = lastRenderEnd - t0;
});

setState("idle");
setView("angle");
renderSummary();
refreshPlanInfo();
offerRecovery();
// "Train from these crashes": the card stays hidden until a run has finished (see cloudTrain.ts).
const cloudTrain = mountCloudTrain({
  report: () =>
    buildReport({
      model: modelInfo!,
      meta: meta!,
      results,
      crashes,
      errors,
      checks,
      limits,
      env: { user_agent: navigator.userAgent, mujoco: "", ort: "" },
    }),
});
setStatus("Upload your .onnx model. The agent does the rest.");
(window as unknown as { __agent: unknown }).__agent = {
  loadModel,
  startAgent,
  findings: () => findings(results, limits, errors),
  get results() {
    return results;
  },
  get crashes() {
    return crashes;
  },
  get errors() {
    return errors;
  },
  get checks() {
    return checks;
  },
  get limits() {
    return limits;
  },
  get state() {
    return state;
  },
  report: () =>
    buildReport({
      model: modelInfo!,
      meta: meta!,
      results,
      crashes,
      errors,
      checks,
      limits,
      env: { user_agent: navigator.userAgent, mujoco: "", ort: "" },
    }),
  labelOf,
};

finishBoot();
document.documentElement.dataset.ready = "1";
