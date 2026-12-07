// Compare page: two robots, same ground, same speed, same shoves. Each runs its own policy in its own MuJoCo world.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import * as ort from "onnxruntime-web/wasm";
import { PhysicsBody, stageTheme } from "./physicsBody.ts";
import { PolicyRunner, type PolicySpec } from "./policyRunner.ts";
import { PRESETS, cleanChallenge, type Challenge } from "./challenge.ts";
import { buildWorld } from "./terrain.ts";
import { FallDetector, type Verdict } from "./fallDetector.ts";
import { REASON_TEXT } from "./crashLog.ts";

const base = import.meta.env.BASE_URL;
ort.env.wasm.wasmPaths = { wasm: base + "ort/ort-wasm-simd-threaded.wasm" };
ort.env.wasm.numThreads = 1;
const DT = 0.02,
  SHOVE_N = 120,
  SHOVE_STEPS = 5,
  COOLDOWN_S = 1;
const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

type Version = { id: string; label: string; file: string; card?: string };
const baseXml = await (await fetch(base + "models/riglab.xml")).text();
const spec = (await (
  await fetch(base + "models/policy_spec.json")
).json()) as PolicySpec;
const manifest = (await (
  await fetch(base + "models/policies.json")
).json()) as { default: string; versions: Version[] };
stageTheme.floor = 0xd3d9df;
stageTheme.gridMajor = 0xaab4be;
stageTheme.gridMinor = 0xc2cad2;

class Lane {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(40, 1, 0.05, 100);
  readonly renderer = new THREE.WebGLRenderer({ antialias: true });
  readonly controls: OrbitControls;
  session?: ort.InferenceSession;
  body?: PhysicsBody;
  runner?: PolicyRunner;
  detector?: FallDetector;
  readonly view: HTMLElement;
  readonly key: string;
  torso = 0;
  goalX: number | null = null;
  verdict: Verdict | null = null;
  finishedAt: number | null = null;
  shoveLeft = 0;

  constructor(view: HTMLElement, key: string) {
    this.view = view;
    this.key = key;
    this.scene.background = new THREE.Color(0xeef1f4);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x7d8791, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(2, 5, 3);
    this.scene.add(sun);
    this.camera.position.set(2.5, 1.5, 3.6);
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    view.prepend(this.renderer.domElement);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enablePan = false;
    this.controls.target.set(0, 0.4, 0);
    new ResizeObserver(() => this.fit()).observe(view);
    this.fit();
  }
  fit() {
    const w = this.view.clientWidth,
      h = this.view.clientHeight;
    if (!w || !h) return;
    this.camera.aspect = w / h;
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
  async build(c: Challenge, speed: number) {
    const world = buildWorld(baseXml, c);
    const next = await PhysicsBody.fromXml(world.xml, world.finish);
    this.body?.dispose();
    this.body = next;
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
    this.reset(speed);
  }
  reset(speed: number) {
    if (!this.body || !this.runner) return;
    this.verdict = null;
    this.finishedAt = null;
    this.shoveLeft = 0;
    this.detector!.reset();
    this.body.data.xfrc_applied.fill(0);
    this.runner.reset();
    this.runner.command[0] = speed;
    this.body.redraw();
  }
  async decide(speed: number) {
    if (!this.runner || !this.body || this.done) return;
    this.body.data.xfrc_applied[6 * this.torso] =
      this.shoveLeft > 0 ? SHOVE_N : 0;
    if (this.shoveLeft > 0) this.shoveLeft--;
    await this.runner.decide();
    const s = this.runner.status();
    this.verdict = this.detector!.check(
      this.runner.time,
      s.upright,
      s.height,
      speed,
    );
    if (this.goalX !== null && this.body.data.qpos[0] >= this.goalX)
      this.finishedAt = this.runner.time;
    if (this.done) this.body.data.xfrc_applied.fill(0);
  }
  stateText() {
    if (this.verdict)
      return `Fell at ${this.verdict.time.toFixed(1)} s: ${REASON_TEXT[this.verdict.reason]}`;
    if (this.finishedAt !== null)
      return `Reached the end in ${this.finishedAt.toFixed(1)} s`;
    return running ? "Running" : "Ready";
  }
  get x() {
    return this.body?.data.qpos[0] ?? 0;
  }
  frame() {
    if (!this.body || !this.runner) return;
    const s = this.runner.status(),
      q = this.body.data.qpos,
      k = this.key;
    $(k + "-state").textContent = this.stateText();
    $(k + "-state").dataset.tone = this.verdict
      ? "fell"
      : this.finishedAt !== null
        ? "done"
        : "";
    $(k + "-time").textContent = this.runner.time.toFixed(1);
    $(k + "-dist").textContent = q[0].toFixed(2);
    $(k + "-up").textContent = s.upright.toFixed(2);
    const target = new THREE.Vector3(q[1], Math.max(q[2], 0.2), q[0]);
    this.camera.position.add(target.clone().sub(this.controls.target));
    this.controls.target.copy(target);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }
}

const lanes = [new Lane($("viewA"), "a"), new Lane($("viewB"), "b")];
let challenge: Challenge = cleanChallenge(PRESETS["Flat ground"]).challenge;
let speed = challenge.speed_mps,
  running = false,
  busy = false,
  owed = 0,
  simTime = 0,
  nextShove = 0;
const idle = async () => {
  while (busy) await new Promise((r) => setTimeout(r, 5));
};
const setRunning = (on: boolean) => {
  running = on;
  $("run").textContent = on ? "Pause" : "Run both";
};
const lock = (on: boolean) =>
  document
    .querySelectorAll<HTMLElement>(
      ".tools button, .tools select, .lh select, .lh input",
    )
    .forEach((e) => ((e as HTMLButtonElement).disabled = on));

// ---- models
let uploaded: ort.InferenceSession | undefined;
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
async function useVersion(i: number) {
  const v = versions.get(sel[i].value)!;
  lanes[i].session = await ort.InferenceSession.create(
    base + "models/policies/" + v.file,
    { executionProviders: ["wasm"] },
  );
  $(`card${"AB"[i]}`).textContent = v.card ?? "";
}
async function rebuild(which = [0, 1]) {
  setRunning(false);
  await idle();
  lock(true);
  try {
    for (const i of which) {
      if (sel[i].value === "upload") {
        lanes[i].session = uploaded;
        $("cardB").textContent =
          "Runs on your device only. Nothing is uploaded.";
      } else await useVersion(i);
    }
    await Promise.all(which.map((i) => lanes[i].build(challenge, speed)));
    owed = 0;
    simTime = 0;
    nextShove = 0;
    lanes.forEach((l) => l.reset(speed));
  } finally {
    lock(false);
  }
}
$<HTMLInputElement>("file").onchange = async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  const note = $("uploadNote");
  note.textContent = "Checking the model...";
  try {
    const s = await ort.InferenceSession.create(
      new Uint8Array(await f.arrayBuffer()),
      { executionProviders: ["wasm"] },
    );
    const n = spec.observation.total;
    const out = await s.run({
      [s.inputNames[0]]: new ort.Tensor("float32", new Float32Array(n), [1, n]),
    });
    if (out[s.outputNames[0]].data.length !== 12) throw new Error("output");
    uploaded = s;
    lanes[1].session = s;
    if (![...sel[1].options].some((o) => o.value === "upload"))
      sel[1].add(new Option("Your model", "upload"));
    sel[1].options[
      [...sel[1].options].findIndex((o) => o.value === "upload")
    ].text = "Your model: " + f.name;
    sel[1].value = "upload";
    $("cardB").textContent = "Runs on your device only. Nothing is uploaded.";
    note.textContent = "";
    await rebuild([1]);
  } catch {
    note.textContent = `That file does not match the riglab policy format (${spec.observation.total} inputs, 12 outputs).`;
  }
  (e.target as HTMLInputElement).value = "";
};
sel.forEach((s, i) => (s.onchange = () => void rebuild([i])));

// ---- shared controls
const preset = $<HTMLSelectElement>("preset");
Object.keys(PRESETS).forEach((n) => preset.add(new Option(n, n)));
preset.onchange = () => {
  challenge = cleanChallenge(PRESETS[preset.value]).challenge;
  speed = challenge.speed_mps;
  syncSpeed();
  void rebuild();
};
const speedEl = $<HTMLInputElement>("speed");
const syncSpeed = () => {
  speedEl.value = String(speed);
  $("speedV").textContent = speed.toFixed(1);
};
speedEl.oninput = () => {
  speed = Number(speedEl.value);
  syncSpeed();
  lanes.forEach((l) => l.runner && (l.runner.command[0] = speed));
};
$("run").onclick = () => setRunning(!running && !lanes.every((l) => l.done));
$("reset").onclick = () => {
  setRunning(false);
  owed = 0;
  simTime = 0;
  nextShove = 0;
  lanes.forEach((l) => l.reset(speed));
};
const shove = () => {
  if (simTime >= nextShove) {
    lanes.forEach((l) => (l.shoveLeft = SHOVE_STEPS));
    nextShove = simTime + COOLDOWN_S;
  }
};
$("shove").onclick = shove;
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
  if (
    e.metaKey ||
    e.ctrlKey ||
    e.altKey ||
    /INPUT|TEXTAREA|SELECT|BUTTON/.test(document.activeElement?.tagName ?? "")
  )
    return;
  const k = e.key.toLowerCase();
  if (k === " ") {
    e.preventDefault();
    $("run").click();
  } else if (k === "r") $("reset").click();
  else if (k === "s") shove();
  else if (k === "+" || k === "=") zoom(-1);
  else if (k === "-") zoom(1);
});

// ---- the loop: both robots take the same 20 ms decision together
async function catchUp() {
  busy = true;
  try {
    while (running && owed >= DT) {
      owed -= DT;
      simTime += DT;
      await Promise.all(lanes.map((l) => l.decide(speed)));
      if (lanes.every((l) => l.done)) setRunning(false);
    }
    lanes.forEach((l) => l.body?.redraw());
  } catch (err) {
    setRunning(false);
    $("summary").textContent = `Error: ${err}`;
  } finally {
    busy = false;
  }
}
function summary() {
  const [a, b] = lanes,
    name = (i: number) =>
      "AB"[i] + " (" + sel[i].selectedOptions[0].text.split(":")[0] + ")";
  const parts = lanes.map((l, i) =>
    l.verdict
      ? `${name(i)} fell at ${l.verdict.time.toFixed(1)} s`
      : l.finishedAt !== null
        ? `${name(i)} finished in ${l.finishedAt.toFixed(1)} s`
        : "",
  );
  if (!simTime) return "Pick a ground and two models, then press Run both.";
  if (a.finishedAt !== null && b.finishedAt !== null)
    return `${a.finishedAt < b.finishedAt ? "A" : "B"} was faster by ${Math.abs(a.finishedAt - b.finishedAt).toFixed(1)} s.`;
  if (a.done && b.done) return parts.join(". ") + ".";
  const gap = Math.abs(a.x - b.x);
  return (
    parts.filter(Boolean).join(". ") +
    (parts.some(Boolean) ? ". " : "") +
    (gap > 0.05
      ? `${a.x > b.x ? "A" : "B"} is ahead by ${gap.toFixed(2)} m.`
      : "Level so far.")
  );
}
let last = performance.now();
function loop(now: number) {
  owed = running && !busy ? Math.min(owed + (now - last) / 1000, 0.1) : owed;
  last = now;
  if (running && !busy) void catchUp();
  lanes.forEach((l) => l.frame());
  $("summary").textContent = summary();
  requestAnimationFrame(loop);
}
syncSpeed();
await rebuild();
document.documentElement.dataset.ready = "1";
requestAnimationFrame(loop);
