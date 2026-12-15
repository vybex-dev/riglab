// Compare page: two robots, same ground, same speed, same shoves. Each runs its own policy in its own MuJoCo world.
//
//   Scenario     a ready-made challenge, a sentence or photo (AI), or any field changed by hand (same as the Simulator)
//   Walk command forward speed, changed live
//   Disturbance  shove strength and automatic shoves, identical for both robots
//   Benchmark    both models through every ready-made scenario, scored in a results sheet
//   Camera       five views, linked orbit, zoom
//
// Fairness rule: both robots take the same 20 ms decision at the same simulated time, so a shove,
// a speed change or a ground change always reaches both of them together.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import * as ort from "onnxruntime-web/wasm";
import { PhysicsBody, stageTheme } from "./physicsBody.ts";
import { PolicyRunner, type PolicySpec } from "./policyRunner.ts";
import {
  EXTREME_LIMITS,
  LIMITS,
  PRESETS,
  challengeFromQuery,
  challengeToQuery,
  cleanChallenge,
  type Challenge,
  type Ground,
} from "./challenge.ts";
import { buildWorld } from "./terrain.ts";
import { finishBoot, loadBinary } from "./boot.ts";
import { FallDetector, type Verdict } from "./fallDetector.ts";
import { REASON_TEXT, describeChallenge, downloadText } from "./crashLog.ts";
import { AiError, askAi, warmAi } from "./askAi.ts";
import { challengeFromAnswer, type AiAnswer } from "./aiChallenge.ts";
import { Telemetry } from "./compareCharts.ts";
import { feedPendingModel } from "./cloudModel.ts";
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
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmBinary = await loadBinary(
  "ort",
  base + "ort/ort-wasm-simd-threaded.wasm",
);
const DT = 0.02,
  SHOVE_STEPS = 5, // a shove lasts 5 decisions = 0.1 s
  COOLDOWN_S = 1,
  SAMPLE_EVERY = 5, // one chart point per 0.1 s
  SUITE_RATE = 8, // the benchmark runs this much faster than real time
  SUITE_CAP_S = 45, // longest a benchmark scenario may take (simulated seconds)
  SUITE_OPEN_CAP_S = 12; // scenarios with no finish line just have to stay up this long
const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

type Version = { id: string; label: string; file: string; card?: string };
const baseXml = await (await fetch(base + "models/riglab.xml")).text();
const spec = (await (
  await fetch(base + "models/policy_spec.json")
).json()) as PolicySpec;
const manifest = (await (
  await fetch(base + "models/policies.json")
).json()) as { default: string; versions: Version[] };
stageTheme.floor = 0xd5dbe1;
stageTheme.gridMajor = 0xb4bdc6;
stageTheme.gridMinor = 0xc9d0d7;
const sky = skyTexture();

// ------------------------------------------------------------------ settings shared by both robots
let challenge: Challenge = cleanChallenge(PRESETS["Flat ground"]).challenge;
let unclamped = false;
let showScan = true;
let lastAiAnswer: Partial<AiAnswer> | null = null;
let pushBannerText = "Shoved";
let pushBannerUntil = 0;
let speed = challenge.speed_mps,
  shoveN = 120,
  autoEvery = 0, // seconds between automatic shoves (0 = off)
  rate = 1, // playback speed
  running = false,
  busy = false,
  owed = 0,
  simTime = 0,
  steps = 0,
  nextShove = 0,
  nextAuto = 0,
  linked = true,
  leader = 0,
  maxSim: number | null = null; // the benchmark sets a time limit; normal runs have none

const cap1 = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ------------------------------------------------------------------ one lane = one robot in one world
class Lane {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(38, 1, 0.05, 100);
  readonly renderer = new THREE.WebGLRenderer({ antialias: true });
  readonly controls: OrbitControls;
  readonly sun = new THREE.DirectionalLight(0xffffff, 2.1);
  session?: ort.InferenceSession;
  body?: PhysicsBody;
  runner?: PolicyRunner;
  detector?: FallDetector;
  readonly view: HTMLElement;
  readonly key: string;
  readonly idx: number;
  readonly hud: HTMLElement;
  torso = 0;
  goalX: number | null = null;
  verdict: Verdict | null = null;
  finishedAt: number | null = null;
  shoveLeft = 0;
  lastShove = -9;
  scanOverlay?: ReturnType<typeof createScanOverlay>;
  tween: { from: THREE.Spherical; to: THREE.Spherical; t0: number } | null =
    null;
  private readonly el = new Map<string, HTMLElement>();

  constructor(view: HTMLElement, key: string, idx: number) {
    this.view = view;
    this.key = key;
    this.idx = idx;
    this.hud = $(`hud${key.toUpperCase()}`);
    this.scene.background = sky;
    this.scene.fog = new THREE.Fog(FOG_COLOR, 9, 34);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a949e, 1.5));
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const sc = this.sun.shadow.camera;
    sc.left = -3.2;
    sc.right = 3.2;
    sc.top = 3.2;
    sc.bottom = -3.2;
    sc.near = 0.5;
    sc.far = 16;
    this.sun.shadow.intensity = 0.55;
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.02;
    this.scene.add(this.sun, this.sun.target);
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    view.prepend(this.renderer.domElement);
    this.camera.position.copy(new THREE.Vector3(0, 0.4, 0).add(VIEWS.angle));
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enablePan = false;
    this.controls.minDistance = 1.3;
    this.controls.maxDistance = 9;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.03;
    this.controls.target.set(0, 0.4, 0);
    this.controls.addEventListener("start", () => {
      this.tween = null; // the person takes over the camera
      leader = this.idx; // and this lane leads when the cameras are linked
    });
    new ResizeObserver(() => this.fit()).observe(view);
    this.fit();
    for (const id of [
      "state",
      "why",
      "time",
      "dist",
      "speed",
      "up",
      "h",
      "prog",
      "push",
    ])
      this.el.set(id, $(`${key}-${id}`));
  }
  fit() {
    const w = this.view.clientWidth,
      h = this.view.clientHeight;
    if (!w || !h) return;
    this.camera.aspect = w / h;
    // Slide the picture to the right so the robot sits clear of the readout card.
    this.camera.setViewOffset(w, h, -w * 0.07, 0, w, h);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }
  infer = async (obs: Float32Array) => {
    const s = this.session!;
    const out = await s.run({
      [s.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]),
    });
    return out[s.outputNames[0]].data as Float32Array;
  };
  get done() {
    return !!this.verdict || this.finishedAt !== null;
  }
  async build(c: Challenge, spd: number) {
    const world = buildWorld(baseXml, c);
    const next = await PhysicsBody.fromXml(world.xml, world.finish);
    this.body?.dispose();
    this.body = next;
    // Tidy the scene: no debug axes, shadows on, a start line and a finish gantry.
    next.root.children
      .filter((o) => o instanceof THREE.AxesHelper)
      .forEach((o) => o.removeFromParent());
    addCourseMarkers(next.root, c, world.goalX, world.spawnLift);
    next.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.receiveShadow = true;
      m.castShadow = !(m.geometry instanceof THREE.PlaneGeometry);
    });
    this.scanOverlay = createScanOverlay(next.root);
    this.scene.add(next.root);
    this.runner = new PolicyRunner(
      next.mujoco,
      next.model,
      next.data,
      spec,
      this.infer,
    );
    this.runner.lift = world.spawnLift;
    this.goalX = world.goalX;
    this.detector = new FallDetector(next.mujoco, next.model, next.data);
    this.torso = next.bodyId("torso");
    this.reset(spd);
  }
  syncScan() {
    if (this.scanOverlay && this.runner)
      this.scanOverlay.sync(
        this.runner.scanStarts,
        this.runner.scanHits,
        showScan,
      );
  }
  reset(spd: number) {
    if (!this.body || !this.runner) return;
    this.verdict = null;
    this.finishedAt = null;
    this.shoveLeft = 0;
    this.lastShove = -9;
    this.detector!.reset();
    this.body.data.xfrc_applied.fill(0);
    this.runner.reset();
    this.runner.command[0] = spd;
    this.body.redraw();
    this.syncScan();
  }
  /** One 20 ms decision. Returns the status after it, or null if this robot is already done. */
  async decide(spd: number) {
    if (!this.runner || !this.body || this.done) return null;
    this.body.data.xfrc_applied[6 * this.torso] =
      this.shoveLeft > 0 ? shoveN : 0;
    if (this.shoveLeft > 0) this.shoveLeft--;
    await this.runner.decide();
    this.syncScan();
    const s = this.runner.status();
    this.verdict = this.detector!.check(
      this.runner.time,
      s.upright,
      s.height,
      spd,
    );
    if (this.goalX !== null && this.body.data.qpos[0] >= this.goalX)
      this.finishedAt = this.runner.time;
    if (this.done) this.body.data.xfrc_applied.fill(0);
    return s;
  }
  get x() {
    return this.body?.data.qpos[0] ?? 0;
  }
  get tone(): "idle" | "run" | "fell" | "done" {
    return this.verdict
      ? "fell"
      : this.finishedAt !== null
        ? "done"
        : running && simTime > 0
          ? "run"
          : "idle";
  }
  offset() {
    return this.camera.position.clone().sub(this.controls.target);
  }
  setView(name: ViewName) {
    const to = new THREE.Spherical().setFromVector3(VIEWS[name]);
    if (reduceMotion) {
      this.tween = null;
      this.camera.position
        .copy(this.controls.target)
        .add(new THREE.Vector3().setFromSpherical(to));
      return;
    }
    this.tween = {
      from: new THREE.Spherical().setFromVector3(this.offset()),
      to,
      t0: performance.now(),
    };
  }
  private text(id: string, v: string) {
    const e = this.el.get(id)!;
    if (e.textContent !== v) e.textContent = v;
  }
  /** Draw one frame. A linked follower passes the leader's camera offset. Returns this lane's offset. */
  frame(now: number, shared: THREE.Vector3 | null): THREE.Vector3 | null {
    if (!this.body || !this.runner) return null;
    const s = this.runner.status(),
      q = this.body.data.qpos;

    // readout
    const tone = this.tone;
    if (this.hud.dataset.tone !== tone) this.hud.dataset.tone = tone;
    let label = "Ready";
    if (this.verdict) label = `Fell at ${this.verdict.time.toFixed(1)} s`;
    else if (this.finishedAt !== null)
      label = `Finished in ${this.finishedAt.toFixed(1)} s`;
    else if (tone === "run") label = "Walking";
    else if (simTime > 0) label = "Paused";
    this.text("state", label);
    const why = this.el.get("why")!;
    why.hidden = !this.verdict;
    if (this.verdict) {
      this.text("why", cap1(REASON_TEXT[this.verdict.reason]));
      why.title = this.verdict.detail;
    }
    this.text("time", this.runner.time.toFixed(1));
    this.text("dist", Math.max(0, q[0]).toFixed(2));
    this.text("speed", Math.max(0, this.body.data.qvel[0]).toFixed(2));
    this.text("up", s.upright.toFixed(2));
    this.text("h", Math.max(0, s.height).toFixed(2));
    this.el.get("prog")!.style.width = this.goalX
      ? `${Math.max(0, Math.min(1, q[0] / this.goalX)) * 100}%`
      : "0%";
    const pushEl = this.el.get("push")!;
    const showPush =
      (!this.done && simTime - this.lastShove < 0.5) ||
      performance.now() < pushBannerUntil;
    if (showPush)
      pushEl.textContent =
        performance.now() < pushBannerUntil ? pushBannerText : "Shoved";
    pushEl.classList.toggle("on", showPush);

    // camera follows the robot
    const target = new THREE.Vector3(q[1], Math.max(q[2], 0.2), q[0]);
    let off: THREE.Vector3;
    if (shared) off = shared;
    else if (this.tween) {
      const k = Math.min(1, (now - this.tween.t0) / 480),
        e = 1 - Math.pow(1 - k, 3),
        { from, to } = this.tween;
      let dTheta = to.theta - from.theta;
      dTheta = Math.atan2(Math.sin(dTheta), Math.cos(dTheta)); // shortest way round
      off = new THREE.Vector3().setFromSpherical(
        new THREE.Spherical(
          from.radius + (to.radius - from.radius) * e,
          from.phi + (to.phi - from.phi) * e,
          from.theta + dTheta * e,
        ),
      );
      if (k >= 1) this.tween = null;
    } else off = this.offset();
    this.controls.target.copy(target);
    this.camera.position.copy(target).add(off);
    this.controls.update();
    // the light and its shadow follow the robot
    this.sun.target.position.copy(target);
    this.sun.position.copy(target).add(new THREE.Vector3(2.4, 5, 3));
    this.renderer.render(this.scene, this.camera);
    return this.offset();
  }
}

const lanes = [new Lane($("viewA"), "a", 0), new Lane($("viewB"), "b", 1)];
const tele = new Telemetry($("cvDist"), $("cvUp"));
const idle = async () => {
  while (busy) await new Promise((r) => setTimeout(r, 5));
};

// ------------------------------------------------------------------ locking the controls while things change
let locks = 0;
let suite: { cancel: boolean } | null = null;
const lockables = () =>
  document.querySelectorAll<
    | HTMLButtonElement
    | HTMLInputElement
    | HTMLSelectElement
    | HTMLTextAreaElement
  >(
    ".rail button, .rail select, .rail input, .rail textarea, .dock button, .lh select, .lh input, .swap, .tele button",
  );
function applyLock() {
  const off = locks > 0 || !!suite;
  lockables().forEach(
    (e) => (e.disabled = off && !e.hasAttribute("data-keep")),
  );
}
const lock = (on: boolean) => {
  locks += on ? 1 : -1;
  applyLock();
};

const runLabel = () =>
  lanes.every((l) => l.done)
    ? "Run again"
    : simTime > 0
      ? "Resume"
      : "Run both";
function setRunning(on: boolean) {
  running = on;
  const b = $("run");
  b.textContent = on ? "Pause" : runLabel();
  b.dataset.on = String(on);
}

// ------------------------------------------------------------------ models
const uploaded: (ort.InferenceSession | undefined)[] = [undefined, undefined];
const uploadName = ["", ""];
const versions = new Map<string, Version>(
  manifest.versions.map((v) => [v.id, v]),
);
const sel = [$<HTMLSelectElement>("selA"), $<HTMLSelectElement>("selB")];
for (const s of sel)
  manifest.versions.forEach((v) => s.add(new Option(v.label, v.id)));
sel[0].value = manifest.default;
sel[1].value = (
  manifest.versions.find((v) => v.id !== manifest.default) ??
  manifest.versions[0]
).id;
const modelLabel = (i: number) =>
  sel[i].value === "upload"
    ? `Your model: ${uploadName[i]}`
    : sel[i].selectedOptions[0].text;
const shortName = (i: number) => modelLabel(i).replace(/\s*\(.*\)\s*$/, "");
const SLOT = ["A", "B"];

async function assignModel(i: number) {
  if (sel[i].value === "upload") {
    lanes[i].session = uploaded[i];
    $(`card${SLOT[i]}`).textContent =
      "Runs on your device only. Nothing is uploaded.";
    return;
  }
  const v = versions.get(sel[i].value)!;
  const bytes = await loadBinary("policy", base + "models/policies/" + v.file);
  lanes[i].session = await ort.InferenceSession.create(bytes, {
    executionProviders: ["wasm"],
  });
  $(`card${SLOT[i]}`).textContent = v.card ?? "";
}

function resetAll() {
  owed = 0;
  simTime = 0;
  steps = 0;
  nextShove = 0;
  nextAuto = autoEvery;
  tele.reset();
  tele.setGoal(lanes[0].goalX);
  lanes.forEach((l, i) => {
    l.reset(speed);
    if (l.body) tele.push(i, 0, l.x, l.runner!.status().upright);
  });
  setRunning(false);
  $("announce").textContent = "";
}

async function rebuild(which = [0, 1]) {
  setRunning(false);
  await idle();
  lock(true);
  try {
    for (const i of which) await assignModel(i);
    await Promise.all(which.map((i) => lanes[i].build(challenge, speed)));
    resetAll();
    paintScenario();
  } finally {
    lock(false);
  }
}

for (const i of [0, 1]) {
  const input = $<HTMLInputElement>(`file${SLOT[i]}`);
  input.onchange = async () => {
    const f = input.files?.[0];
    if (!f) return;
    const note = $("aiStatus");
    note.className = "note";
    note.textContent = "Checking the model...";
    try {
      const s = await ort.InferenceSession.create(
        new Uint8Array(await f.arrayBuffer()),
        { executionProviders: ["wasm"] },
      );
      const n = spec.observation.total;
      const out = await s.run({
        [s.inputNames[0]]: new ort.Tensor("float32", new Float32Array(n), [
          1,
          n,
        ]),
      });
      if (out[s.outputNames[0]].data.length !== 12) throw new Error("output");
      uploaded[i] = s;
      uploadName[i] = f.name;
      let opt = [...sel[i].options].find((o) => o.value === "upload");
      if (!opt) sel[i].add((opt = new Option("", "upload")));
      opt.text = "Your model: " + f.name;
      sel[i].value = "upload";
      note.textContent = `${f.name} loaded as robot ${SLOT[i]}. It runs on your device only.`;
      await rebuild([i]);
    } catch {
      note.className = "note err";
      note.textContent = `That file does not match the riglab policy format (${spec.observation.total} inputs, 12 outputs). See body/policy_spec.json.`;
    }
    input.value = "";
  };
  sel[i].onchange = () => void rebuild([i]);
}
$("swap").onclick = async () => {
  const picked = [sel[0].value, sel[1].value];
  [uploaded[0], uploaded[1]] = [uploaded[1], uploaded[0]];
  [uploadName[0], uploadName[1]] = [uploadName[1], uploadName[0]];
  for (const i of [0, 1]) {
    let o = [...sel[i].options].find((x) => x.value === "upload");
    if (uploadName[i]) {
      if (!o) sel[i].add((o = new Option("", "upload")));
      o.text = "Your model: " + uploadName[i];
    } else o?.remove();
  }
  sel[0].value = picked[1];
  sel[1].value = picked[0];
  await rebuild();
};

// ------------------------------------------------------------------ the scenario controls (same fields as the Simulator)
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
const paint = (input: HTMLInputElement) => {
  const lo = Number(input.min),
    hi = Number(input.max);
  input.style.setProperty(
    "--p",
    `${hi > lo ? ((Number(input.value) - lo) / (hi - lo)) * 100 : 0}%`,
  );
};

const fieldEls = new Map<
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
  fieldEls.set(def.key, { row, input, out, def });
  input.oninput = () => {
    out.textContent = Number(input.value).toFixed(def.digits) + def.unit;
    paint(input);
  };
  input.onchange = () => void applyFields(); // rebuild the ground when the slider is released
}

const presetSel = $<HTMLSelectElement>("preset");
Object.keys(PRESETS).forEach((n) => presetSel.add(new Option(n, n)));
presetSel.add(new Option("Custom", "__custom"));
const sameGround = (a: Challenge, b: Challenge) =>
  (Object.keys(a) as (keyof Challenge)[]).every(
    (k) => k === "speed_mps" || k === "note" || a[k] === b[k],
  );

/** Make the controls show the current challenge (and hide the ones that do not apply). */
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
  for (const { row, input, out, def } of fieldEls.values()) {
    const [lo, hi] = rangeOf(def.key);
    input.min = String(lo);
    input.max = String(hi);
    input.step = String(def.step);
    input.value = String(challenge[def.key]);
    out.textContent = Number(challenge[def.key]).toFixed(def.digits) + def.unit;
    input.title = `${unclamped ? "Unclamped" : "Trained"} range: ${lo} to ${hi}`;
    paint(input);
    row.hidden = !def.grounds.includes(challenge.ground);
  }
  syncSpeed();
  $<HTMLInputElement>("unclamped").checked = unclamped;
  $<HTMLInputElement>("seed").value = String(challenge.seed);
  $("seedRow").hidden =
    challenge.ground !== "rough" && challenge.ground !== "mountain";
  $<HTMLTextAreaElement>("json").value = JSON.stringify(challenge);
  const match = Object.keys(PRESETS).find((n) =>
    sameGround(PRESETS[n], challenge),
  );
  presetSel.value = match ?? "__custom";
  const note = $("changes");
  note.className = changes.length ? "note warn" : "note";
  note.textContent = changes.length
    ? (unclamped ? "Unclamped: " : "Scaled & clamped: ") + changes.join("; ")
    : unclamped
      ? "Clamp off — testing past trained range."
      : "";
}

/** Clean any input, show it, and rebuild both worlds. */
async function setChallenge(input: unknown, extra: string[] = []) {
  const cleaned = cleanChallenge(input, { unclamped });
  challenge = cleaned.challenge;
  speed = challenge.speed_mps;
  showChallenge([...extra, ...cleaned.changes]);
  await rebuild();
}
async function applyFields() {
  lastAiAnswer = null;
  const next: Record<string, unknown> = { ...challenge, speed_mps: speed };
  for (const { input, def } of fieldEls.values())
    next[def.key] = Number(input.value);
  next.seed = Number($<HTMLInputElement>("seed").value);
  next.note = "";
  await setChallenge(next);
}
presetSel.onchange = () => {
  lastAiAnswer = null;
  if (presetSel.value !== "__custom")
    void setChallenge(PRESETS[presetSel.value]);
};
document
  .querySelectorAll<HTMLButtonElement>("#groundChips button")
  .forEach((b) => {
    b.onclick = () => {
      lastAiAnswer = null;
      if (b.dataset.g === challenge.ground) return;
      void setChallenge({
        ...challenge,
        ground: b.dataset.g,
        speed_mps: speed,
        note: "",
      });
    };
  });
document
  .querySelectorAll<HTMLButtonElement>("#dirChips button")
  .forEach((b) => {
    b.onclick = () => {
      lastAiAnswer = null;
      void setChallenge({
        ...challenge,
        direction: b.dataset.d,
        speed_mps: speed,
        note: "",
      });
    };
  });
$<HTMLInputElement>("unclamped").onchange = () => {
  unclamped = $<HTMLInputElement>("unclamped").checked;
  if (lastAiAnswer) {
    const res = challengeFromAnswer(lastAiAnswer, { unclamped });
    if (res.ok) {
      $("aiClamp").className = res.changes.length ? "note warn" : "note";
      $("aiClamp").textContent = res.changes.length
        ? res.changes.join(" \u00b7 ")
        : "";
      void setChallenge(res.challenge, res.changes);
      return;
    }
  }
  void setChallenge(challenge);
};
$<HTMLInputElement>("seed").onchange = () => void applyFields();
$("newSeed").onclick = () => {
  $<HTMLInputElement>("seed").value = String(
    Math.floor(Math.random() * 100000),
  );
  void applyFields();
};

// speed: live, no rebuild
const speedEl = $<HTMLInputElement>("speed");
function syncSpeed() {
  const [, hi] = unclamped ? EXTREME_LIMITS.speed_mps : LIMITS.speed_mps;
  speedEl.min = String(LIMITS.speed_mps[0]);
  speedEl.max = String(hi);
  speedEl.value = String(speed);
  $("speedV").textContent = speed.toFixed(1) + " m/s";
  paint(speedEl);
}
speedEl.oninput = () => {
  speed = Number(speedEl.value);
  challenge.speed_mps = speed;
  syncSpeed();
  lanes.forEach((l) => l.runner && (l.runner.command[0] = speed));
  $<HTMLTextAreaElement>("json").value = JSON.stringify(challenge);
};

// disturbance
const forceEl = $<HTMLInputElement>("force");
paint(forceEl);
forceEl.oninput = () => {
  shoveN = Number(forceEl.value);
  $("forceV").textContent = shoveN + " N";
  paint(forceEl);
};
document
  .querySelectorAll<HTMLButtonElement>("#autoChips button")
  .forEach((b) => {
    b.onclick = () => {
      autoEvery = Number(b.dataset.s);
      nextAuto =
        autoEvery > 0 ? Math.ceil((simTime + 0.01) / autoEvery) * autoEvery : 0;
      document
        .querySelectorAll("#autoChips button")
        .forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    };
  });

// words and photo: the AI fills the challenge; the person looks at it and presses Run
const aiPhoto = $<HTMLInputElement>("aiPhoto");
let photoUrl: string | null = null;
function setPhotoPreview(file: File | null) {
  if (photoUrl) {
    URL.revokeObjectURL(photoUrl);
    photoUrl = null;
  }
  $("aiPhotoLbl").textContent = file ? "Photo ready" : "Add photo";
  $("aiPhotoWrap").hidden = !file;
  if (file) {
    photoUrl = URL.createObjectURL(file);
    $<HTMLImageElement>("aiPhotoImg").src = photoUrl;
  }
}
aiPhoto.onchange = () => setPhotoPreview(aiPhoto.files?.[0] ?? null);
$("aiPhotoClear").onclick = () => {
  aiPhoto.value = "";
  setPhotoPreview(null);
};
$("aiAsk").onclick = async () => {
  const button = $<HTMLButtonElement>("aiAsk");
  const status = $("aiStatus");
  const aiClamp = $("aiClamp");
  button.disabled = true;
  aiClamp.textContent = "";
  status.className = "note";
  status.innerHTML = `<span class="ai-spin" aria-hidden="true"></span>Reading prompt \u2192 Scaling \u2192 Building`;
  try {
    const answer = await askAi(
      $<HTMLTextAreaElement>("aiText").value,
      aiPhoto.files?.[0] ?? null,
    );
    status.innerHTML = `<span class="ai-spin" aria-hidden="true"></span>Scaling to robot \u2192 Building`;
    const result = challengeFromAnswer(answer, { unclamped });
    if (!result.ok) throw new AiError(result.reason);
    lastAiAnswer = answer;
    status.innerHTML = `<span class="ai-spin" aria-hidden="true"></span>Building 3D terrain...`;
    await setChallenge(result.challenge, result.changes);
    status.textContent = "Scenario built. Check it, then press Run both.";
    aiClamp.className = result.changes.length ? "note warn" : "note";
    aiClamp.textContent = result.changes.length
      ? result.changes.join(" \u00b7 ")
      : "";
  } catch (e) {
    status.className = "note err";
    status.textContent =
      (e instanceof AiError ? e.message : "Something went wrong.") +
      " You can pick a ready-made scenario instead.";
    presetSel.focus();
  } finally {
    button.disabled = false;
  }
};
$("loadJson").onclick = () => {
  lastAiAnswer = null;
  try {
    void setChallenge(JSON.parse($<HTMLTextAreaElement>("json").value));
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

// ------------------------------------------------------------------ run, reset, shove, playback
$("run").onclick = () => {
  if (suite) return;
  if (running) return setRunning(false);
  if (lanes.every((l) => l.done)) resetAll(); // "Run again"
  setRunning(true);
};
$("reset").onclick = () => !suite && resetAll();
const shove = () => {
  if (!lanes.some((l) => !l.done)) return;
  if (!running) {
    pushBannerText = "Start run first";
    pushBannerUntil = performance.now() + 850;
    return;
  }
  if (simTime < nextShove) {
    pushBannerText = `Cooldown ${(nextShove - simTime).toFixed(1)} s`;
    pushBannerUntil = performance.now() + 650;
    return;
  }
  lanes.forEach((l) => {
    if (l.done) return;
    l.shoveLeft = SHOVE_STEPS;
    l.lastShove = simTime;
  });
  nextShove = simTime + COOLDOWN_S;
  pushBannerText = "Shoved";
  pushBannerUntil = performance.now() + 550;
};
$("shove").onclick = shove;
function setRate(r: number) {
  rate = r;
  document
    .querySelectorAll("#rateGrp button")
    .forEach((x) =>
      x.setAttribute(
        "aria-pressed",
        String(Number((x as HTMLElement).dataset.r) === r),
      ),
    );
}
document
  .querySelectorAll<HTMLButtonElement>("#rateGrp button")
  .forEach((b) => (b.onclick = () => setRate(Number(b.dataset.r))));

// ------------------------------------------------------------------ camera
function setView(v: ViewName) {
  document
    .querySelectorAll("#viewGrp button")
    .forEach((x) =>
      x.setAttribute(
        "aria-pressed",
        String((x as HTMLElement).dataset.v === v),
      ),
    );
  lanes.forEach((l) => l.setView(v));
}
document
  .querySelectorAll<HTMLButtonElement>("#viewGrp button")
  .forEach((b) => (b.onclick = () => setView(b.dataset.v as ViewName)));
const setLink = (on: boolean) => {
  linked = on;
  $("link").setAttribute("aria-pressed", String(on));
};
$("link").onclick = () => setLink(!linked);
$<HTMLInputElement>("showScan").onchange = () => {
  showScan = $<HTMLInputElement>("showScan").checked;
  lanes.forEach((l) => l.syncScan());
};
const zoom = (d: number) =>
  lanes.forEach((l) =>
    l.renderer.domElement.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: d * 240,
        bubbles: true,
        cancelable: true,
      }),
    ),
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
  if (e.metaKey || e.ctrlKey || e.altKey || $("results").hasAttribute("open"))
    return;
  const tag = document.activeElement?.tagName ?? "";
  const k = e.key.toLowerCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return;
  if (
    tag === "INPUT" &&
    (document.activeElement as HTMLInputElement).type !== "range"
  )
    return;
  if (tag === "BUTTON" && (k === " " || k === "enter")) return; // let the focused button take it
  if (k === " ") {
    e.preventDefault();
    $("run").click();
  } else if (k === "r") $("reset").click();
  else if (k === "s") $("shove").click();
  else if (k === "l") setLink(!linked);
  else if (k === "+" || k === "=") zoom(-1);
  else if (k === "-") zoom(1);
  else if (/^[1-5]$/.test(k)) setView(VIEW_NAMES[Number(k) - 1]);
});

// ------------------------------------------------------------------ who is ahead?
type Kind = "finished" | "survived" | "fell";
type Res = { kind: Kind; time: number; dist: number; reason?: string };
const resOf = (l: Lane): Res => ({
  kind: l.verdict ? "fell" : l.finishedAt !== null ? "finished" : "survived",
  time: l.verdict ? l.verdict.time : (l.finishedAt ?? l.runner?.time ?? 0),
  dist: Math.max(0, l.x),
  reason: l.verdict ? REASON_TEXT[l.verdict.reason] : undefined,
});
/** 0 = A is better, 1 = B is better, null = level. Finished beats still standing beats fell. */
function better(a: Res, b: Res): 0 | 1 | null {
  const rank = { finished: 2, survived: 1, fell: 0 } as const;
  if (a.kind !== b.kind) return rank[a.kind] > rank[b.kind] ? 0 : 1;
  if (a.kind === "finished")
    return Math.abs(a.time - b.time) < 0.05 ? null : a.time < b.time ? 0 : 1;
  if (Math.abs(a.dist - b.dist) > 0.05) return a.dist > b.dist ? 0 : 1;
  if (a.kind === "fell" && Math.abs(a.time - b.time) > 0.2)
    return a.time > b.time ? 0 : 1;
  return null;
}

type Outcome = {
  tone: "idle" | "live" | "win" | "loss" | "level";
  head: string;
  sub: string;
  lead: 0 | 1 | null;
  final: boolean;
};
function outcome(): Outcome {
  const [a, b] = lanes;
  if (!simTime)
    return {
      tone: "idle",
      head: "Same ground, same shoves",
      sub: "Press Run both to start the test. Both robots get every command at the same moment.",
      lead: null,
      final: false,
    };
  const ra = resOf(a),
    rb = resOf(b),
    w = better(ra, rb),
    gap = Math.abs(ra.dist - rb.dist);
  const final = a.done && b.done;
  const N = (i: number) => `${SLOT[i]} (${shortName(i)})`;
  if (!final) {
    const parts = [a, b].flatMap((l, i) =>
      l.verdict
        ? [`${N(i)} fell at ${l.verdict.time.toFixed(1)} s`]
        : l.finishedAt !== null
          ? [`${N(i)} finished in ${l.finishedAt.toFixed(1)} s`]
          : [],
    );
    const head =
      w === null
        ? "Level so far"
        : `${SLOT[w]} leads${ra.kind === rb.kind && gap > 0.05 ? ` by ${gap.toFixed(2)} m` : ""}`;
    return {
      tone: "live",
      head,
      sub: parts.join(". ") || (running ? "Both still walking." : "Paused."),
      lead: w,
      final: false,
    };
  }
  if (ra.kind === "finished" && rb.kind === "finished")
    return w === null
      ? {
          tone: "level",
          head: "Dead heat",
          sub: `Both finished in about ${ra.time.toFixed(1)} s.`,
          lead: null,
          final: true,
        }
      : {
          tone: "win",
          head: `${SLOT[w]} wins by ${Math.abs(ra.time - rb.time).toFixed(1)} s`,
          sub: `${N(0)} ${ra.time.toFixed(1)} s, ${N(1)} ${rb.time.toFixed(1)} s.`,
          lead: w,
          final: true,
        };
  if (ra.kind === "fell" && rb.kind === "fell")
    return {
      tone: w === null ? "level" : "loss",
      head:
        w === null ? "Both fell together" : `Both fell. ${SLOT[w]} got further`,
      sub: `${N(0)} fell at ${ra.time.toFixed(1)} s (${ra.dist.toFixed(2)} m). ${N(1)} fell at ${rb.time.toFixed(1)} s (${rb.dist.toFixed(2)} m).`,
      lead: w,
      final: true,
    };
  if (ra.kind === "survived" && rb.kind === "survived")
    return {
      tone: w === null ? "level" : "win",
      head: w === null ? "Both stayed up" : `${SLOT[w]} got further`,
      sub: `${N(0)} ${ra.dist.toFixed(2)} m, ${N(1)} ${rb.dist.toFixed(2)} m.`,
      lead: w,
      final: true,
    };
  const f = ra.kind === "fell" ? 0 : 1;
  const [rw, rl] = f === 0 ? [rb, ra] : [ra, rb];
  return {
    tone: "win",
    head: `${SLOT[1 - f]} wins`,
    sub: `${N(1 - f)} ${rw.kind === "finished" ? `finished in ${rw.time.toFixed(1)} s` : "stayed on its feet"}. ${N(f)} fell at ${rl.time.toFixed(1)} s: ${rl.reason}.`,
    lead: (1 - f) as 0 | 1,
    final: true,
  };
}

// ------------------------------------------------------------------ the strip under the lanes
const cache = new Map<string, string>();
const put = (id: string, v: string) => {
  if (cache.get(id) !== v) {
    cache.set(id, v);
    $(id).textContent = v;
  }
};
const scenarioLine = () =>
  `${cap1(describeChallenge(challenge))}, grip ${challenge.grip.toFixed(2)}, asked ${speed.toFixed(1)} m/s`;
function paintScenario() {
  const g = lanes[0].goalX;
  $("flag").hidden = g === null;
  put("endLbl", g === null ? "Open ground" : `Finish, ${g.toFixed(1)} m`);
}
function paintStrip() {
  const o = outcome();
  put("headline", o.head);
  put("subline", o.sub);
  $("headline").dataset.tone =
    o.tone === "live" || o.tone === "level" ? "idle" : o.tone;
  put("scenarioLine", scenarioLine());
  // pills in the lane headers
  lanes.forEach((_, i) => {
    const pill = $(`pill${SLOT[i]}`);
    let text = "",
      tone = "";
    if (o.lead === i && simTime) {
      text = o.final ? "Winner" : "Leading";
      tone = "win";
    } else if (o.final && o.lead === 1 - i) {
      text = "Behind";
      tone = "lose";
    }
    pill.hidden = !text;
    put(`pill${SLOT[i]}`, text);
    pill.dataset.tone = tone;
  });
  // race track
  const g = lanes[0].goalX;
  const far = Math.max(0, ...lanes.map((l) => l.x));
  const scale = g ?? Math.max(4, Math.ceil(far + 1));
  if (g === null) put("endLbl", `Open ground, ${scale} m`);
  const w = Math.max(0, $("trk").clientWidth - 14);
  lanes.forEach((l, i) => {
    const k = Math.max(0, Math.min(1, l.x / scale));
    const tok = $(`tok${SLOT[i]}`);
    tok.style.left = `${k * w}px`;
    $(`fill${SLOT[i]}`).style.width = `${k * w}px`;
    tok.dataset.s = l.verdict ? "fell" : l.finishedAt !== null ? "done" : "";
  });
  if (o.final && !cache.get("announced")) {
    cache.set("announced", "1");
    $("announce").textContent = `${o.head}. ${o.sub}`;
  }
  if (!o.final) cache.delete("announced");
}

$("teleToggle").onclick = () => {
  const t = $("tele");
  const min = t.classList.toggle("min");
  $("teleToggle").textContent = min ? "Show charts" : "Hide charts";
  $("teleToggle").setAttribute("aria-expanded", String(!min));
  tele.draw();
};
function runReport() {
  const res = lanes.map(resOf);
  const o = outcome();
  return {
    schema: 1,
    app: "riglab-compare",
    created: new Date().toISOString(),
    challenge: { ...challenge, speed_mps: speed },
    disturbance: { shove_n: shoveN, auto_shove_every_s: autoEvery || null },
    simulated_seconds: Number(simTime.toFixed(2)),
    headline: o.head,
    robots: lanes.map((_, i) => ({
      slot: SLOT[i],
      model: modelLabel(i),
      status: res[i].kind,
      time_s: Number(res[i].time.toFixed(2)),
      distance_m: Number(res[i].dist.toFixed(2)),
      fall_reason: res[i].reason ?? null,
    })),
  };
}
$("export").onclick = () =>
  downloadText(
    `riglab-compare-${Date.now().toString(36)}.json`,
    JSON.stringify(runReport(), null, 1),
  );

// ------------------------------------------------------------------ the loop: both robots take the same 20 ms decision together
async function catchUp() {
  busy = true;
  try {
    while (running && owed >= DT) {
      owed -= DT;
      simTime += DT;
      steps++;
      if (autoEvery > 0 && simTime >= nextAuto) {
        shove();
        nextAuto += autoEvery;
      }
      const status = await Promise.all(lanes.map((l) => l.decide(speed)));
      status.forEach((s, i) => {
        if (!s) return;
        const l = lanes[i];
        if (steps % SAMPLE_EVERY === 0 || l.done)
          tele.push(i, l.runner!.time, l.x, s.upright);
        if (l.done) tele.end(i, l.runner!.time, l.verdict ? "fell" : "done");
      });
      if (lanes.every((l) => l.done) || (maxSim !== null && simTime >= maxSim))
        setRunning(false);
    }
    lanes.forEach((l) => l.body?.redraw());
  } catch (err) {
    setRunning(false);
    put("headline", "Something stopped the run");
    put("subline", String(err));
  } finally {
    busy = false;
  }
}

// ------------------------------------------------------------------ benchmark: every ready-made scenario, both models
type Row = {
  name: string;
  challenge: Challenge;
  a: Res;
  b: Res;
  winner: 0 | 1 | null;
};
type Suite = {
  created: string;
  models: string[];
  disturbance: { shove_n: number; auto_s: number | null };
  rows: Row[];
};
let lastSuite: Suite | null = null;

async function runSuite() {
  if (suite) return;
  const saved = { challenge: { ...challenge, speed_mps: speed }, rate };
  const run = { cancel: false };
  suite = run;
  $("suiteBar").hidden = false;
  applyLock();
  const rows: Row[] = [];
  const names = Object.keys(PRESETS);
  try {
    for (let i = 0; i < names.length && !run.cancel; i++) {
      $("suiteStep").textContent = `${i + 1} of ${names.length}: ${names[i]}`;
      $("suiteFill").style.width = `${(i / names.length) * 100}%`;
      await setChallenge(PRESETS[names[i]]);
      maxSim = lanes[0].goalX === null ? SUITE_OPEN_CAP_S : SUITE_CAP_S;
      setRunning(true);
      while (running && !run.cancel)
        await new Promise((r) => setTimeout(r, 40));
      setRunning(false);
      await idle();
      if (run.cancel) break;
      const [a, b] = lanes.map(resOf);
      rows.push({
        name: names[i],
        challenge: { ...challenge },
        a,
        b,
        winner: better(a, b),
      });
    }
  } finally {
    maxSim = null;
    suite = null;
    $("suiteBar").hidden = true;
    await setChallenge(saved.challenge);
    setRate(saved.rate);
    applyLock();
  }
  if (!run.cancel && rows.length) {
    lastSuite = {
      created: new Date().toISOString(),
      models: [modelLabel(0), modelLabel(1)],
      disturbance: { shove_n: shoveN, auto_s: autoEvery || null },
      rows,
    };
    $("suiteLast").hidden = false;
    showResults();
  }
}
$("suiteBtn").onclick = () => void runSuite();
$("suiteCancel").onclick = () => suite && (suite.cancel = true);
$("suiteLast").onclick = () => showResults();

function outcomeCell(r: Res, win: boolean) {
  const td = document.createElement("td");
  if (win) td.className = "win";
  const wrap = document.createElement("div");
  wrap.className = "oc";
  wrap.dataset.k = r.kind;
  const dot = document.createElement("span");
  dot.className = "dot";
  const text = document.createElement("div");
  const b = document.createElement("b");
  const small = document.createElement("small");
  if (r.kind === "finished") {
    b.textContent = `Finished in ${r.time.toFixed(1)} s`;
    small.textContent = `${r.dist.toFixed(2)} m covered`;
  } else if (r.kind === "fell") {
    b.textContent = `Fell at ${r.time.toFixed(1)} s`;
    small.textContent = `${cap1(r.reason ?? "fell")}, after ${r.dist.toFixed(2)} m`;
  } else {
    b.textContent = `Stayed up ${r.time.toFixed(0)} s`;
    small.textContent = `${r.dist.toFixed(2)} m covered`;
  }
  text.append(b, small);
  wrap.append(dot, text);
  td.append(wrap);
  return td;
}
function showResults() {
  const s = lastSuite;
  if (!s) return;
  $("resSub").textContent =
    `${s.rows.length} scenarios. Shoves: ${s.disturbance.auto_s ? `${s.disturbance.shove_n} N every ${s.disturbance.auto_s} s` : "none"}.`;
  $("resA").textContent = s.models[0];
  $("resB").textContent = s.models[1];
  const body = $("resRows");
  body.replaceChildren();
  const score = [0, 0],
    ok = [0, 0];
  for (const r of s.rows) {
    const tr = document.createElement("tr");
    const name = document.createElement("td");
    name.className = "sn";
    name.textContent = r.name;
    tr.append(
      name,
      outcomeCell(r.a, r.winner === 0),
      outcomeCell(r.b, r.winner === 1),
    );
    body.append(tr);
    if (r.winner !== null) score[r.winner]++;
    if (r.a.kind !== "fell") ok[0]++;
    if (r.b.kind !== "fell") ok[1]++;
  }
  const tot = $("resTotal");
  tot.replaceChildren();
  [
    "Scenarios won",
    `${score[0]} of ${s.rows.length}, stayed up in ${ok[0]}`,
    `${score[1]} of ${s.rows.length}, stayed up in ${ok[1]}`,
  ].forEach((t) => {
    const td = document.createElement("td");
    td.textContent = t;
    tot.append(td);
  });
  const dlg = $<HTMLDialogElement>("results");
  if (!dlg.open) dlg.showModal();
}
const suiteJson = () =>
  JSON.stringify(
    { schema: 1, app: "riglab-compare-benchmark", ...lastSuite },
    null,
    1,
  );
$("resClose").onclick = () => $<HTMLDialogElement>("results").close();
$("resCopy").onclick = () => void navigator.clipboard?.writeText(suiteJson());
$("resDownload").onclick = () =>
  downloadText(`riglab-benchmark-${Date.now().toString(36)}.json`, suiteJson());

// ------------------------------------------------------------------ go
let last = performance.now();
function loop(now: number) {
  const k = suite ? SUITE_RATE : rate;
  owed =
    running && !busy
      ? Math.min(owed + ((now - last) / 1000) * k, 0.1 * k)
      : owed;
  last = now;
  if (running && !busy) void catchUp();
  const lead = lanes[leader].frame(now, null);
  lanes.forEach((l, i) => i !== leader && l.frame(now, linked ? lead : null));
  paintStrip();
  tele.draw();
  if (!running && $("run").textContent !== runLabel())
    $("run").textContent = runLabel(); // a run that ends by itself
  requestAnimationFrame(loop);
}
warmAi();
const shared = challengeFromQuery(location.search);
if (shared) {
  unclamped = shared.unclamped;
  const cleaned = cleanChallenge(shared.raw, { unclamped });
  challenge = cleaned.challenge;
  speed = challenge.speed_mps;
  showChallenge(cleaned.changes);
} else {
  showChallenge();
}
setView("angle");
await rebuild();
setLink(true);
finishBoot();
document.documentElement.dataset.ready = "1";
requestAnimationFrame(loop);
// A model trained from the Auto agent page waits in the browser: load it as robot B through the "Load .onnx" input.
void feedPendingModel($<HTMLInputElement>("fileB"));
