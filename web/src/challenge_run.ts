// Phase 4, step 2: the challenge page with its controls.
// Open /challenge.html while `npm run dev` is running.
//
//   Run / Reset / Shove   start, stop and push the robot
//   Speed                 changes while it walks
//   Policy version        pick which trained policy drives the robot (list: models/policies.json)
//   Challenge             pick a preset, or change any field; the ground is rebuilt when you let go
//   Challenge as JSON     see, copy or paste the exact challenge (the same object the crash log will save)
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import * as ort from "onnxruntime-web/wasm";
import { PhysicsBody } from "./physicsBody.ts";
import { PolicyRunner, type PolicySpec } from "./policyRunner.ts";
import { LIMITS, PRESETS, cleanChallenge, type Challenge, type Ground } from "./challenge.ts";
import { buildWorld } from "./terrain.ts";
import { FallDetector, type Verdict } from "./fallDetector.ts";

const base = import.meta.env.BASE_URL;
ort.env.wasm.wasmPaths = { wasm: base + "ort/ort-wasm-simd-threaded.wasm" };
ort.env.wasm.numThreads = 1; // GitHub Pages cannot send the headers that more threads need

const POLICY_DT = 0.02;
const SHOVE_DECISIONS = 5; // a shove lasts 5 decisions = 0.1 s
const SHOVE_FORCE_N = 120;
const SHOVE_COOLDOWN_S = 1.0; // simulated seconds; presses inside this window are ignored

type PolicyVersion = { id: string; label: string; file: string; card?: string };
type Shove = { t: number; force_n: number };

const REASON_TEXT = { head_or_torso_hit: "head or torso hit", tilt: "too much tilt", too_low: "body too low", stuck: "stuck" } as const;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusEl = $("status");
const readout = $("readout");

// ------------------------------------------------------------------ scene
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xdde3ea);
const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.05, 100);
camera.position.set(1.6, 1.0, 2.4);
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
document.body.appendChild(renderer.domElement);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.4, 0);
scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2));
const sun = new THREE.DirectionalLight(0xffffff, 2);
sun.position.set(2, 5, 3);
scene.add(sun);

// ------------------------------------------------------------------ policies
const baseXml = await (await fetch(base + "models/riglab.xml")).text();
const spec = (await (await fetch(base + "models/policy_spec.json")).json()) as PolicySpec;
const manifest = (await (await fetch(base + "models/policies.json")).json()) as { default: string; versions: PolicyVersion[] };

let session!: ort.InferenceSession;
let currentPolicy!: PolicyVersion;
// The runner calls this for every decision. It always uses whichever session is current.
const infer = async (obs: Float32Array) => {
  const result = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]) });
  return result[session.outputNames[0]].data as Float32Array;
};
async function loadPolicy(v: PolicyVersion) {
  session = await ort.InferenceSession.create(base + "models/policies/" + v.file, { executionProviders: ["wasm"] });
  currentPolicy = v;
  $("card").textContent = v.card ?? "";
}

// ------------------------------------------------------------------ the live state
let body!: PhysicsBody;
let runner!: PolicyRunner;
let torsoId = 0;
let challenge!: Challenge;
let running = false;
let verdict: Verdict | null = null; // why the run failed (null = still fine). Only the FIRST failure is kept.
let stopOnFail = true; // false = log the failure but let the robot keep trying
let finishedAt: number | null = null; // time the robot reached the end of the ground
let goalX: number | null = null;
let detector!: FallDetector;
let busy = false; // a decision is in flight; never replace the body or the policy meanwhile
let owed = 0; // real time not yet simulated
let shoveLeft = 0;
let nextShoveAllowed = 0;
let shoves: Shove[] = [];

const idle = async () => {
  while (busy) await new Promise((r) => setTimeout(r, 5));
};

function setRunning(on: boolean) {
  running = on;
  $<HTMLButtonElement>("run").textContent = on ? "Pause" : "Run policy";
}

function resetRobot() {
  setRunning(false);
  verdict = null;
  finishedAt = null;
  detector.reset();
  shoveLeft = 0;
  nextShoveAllowed = 0;
  shoves = [];
  body.data.xfrc_applied.fill(0);
  runner.reset();
  runner.command[0] = challenge.speed_mps;
  body.redraw();
}

/** Build the ground for `input` and put a fresh robot on it. */
async function loadChallenge(input: unknown) {
  setRunning(false);
  const cleaned = cleanChallenge(input);
  challenge = cleaned.challenge;
  const world = buildWorld(baseXml, challenge);
  const next = await PhysicsBody.fromXml(world.xml, world.finish);
  await idle();
  if (body) body.dispose();
  body = next;
  scene.add(body.root);
  runner = new PolicyRunner(body.mujoco, body.model, body.data, spec, infer);
  runner.lift = world.spawnLift;
  goalX = world.goalX;
  detector = new FallDetector(body.mujoco, body.model, body.data);
  torsoId = body.bodyId("torso");
  resetRobot();
  showChallenge(cleaned.changes);
}

// ------------------------------------------------------------------ the challenge controls
type Slider = { key: keyof Challenge; label: string; grounds: Ground[]; step: number; digits: number };
const SLIDERS: Slider[] = [
  { key: "steps", label: "stairs", grounds: ["stairs"], step: 1, digits: 0 },
  { key: "rise_cm", label: "rise (cm)", grounds: ["stairs"], step: 0.5, digits: 1 },
  { key: "tread_cm", label: "tread (cm)", grounds: ["stairs"], step: 1, digits: 0 },
  { key: "slope_deg", label: "slope (deg)", grounds: ["slope", "mountain"], step: 0.5, digits: 1 },
  { key: "rough_cm", label: "bumps (cm)", grounds: ["rough", "mountain"], step: 0.5, digits: 1 },
  { key: "grip", label: "grip", grounds: ["flat", "stairs", "slope", "mountain", "rough"], step: 0.05, digits: 2 },
];
const rangeOf = (key: keyof Challenge): readonly [number, number] =>
  key === "slope_deg" && challenge.ground === "mountain" ? LIMITS.mountain_slope_deg : (LIMITS as Record<string, readonly [number, number]>)[key];

const sliderEls = new Map<keyof Challenge, { row: HTMLElement; input: HTMLInputElement; out: HTMLElement; def: Slider }>();
for (const def of SLIDERS) {
  const row = document.createElement("label");
  row.className = "f";
  row.append(def.label);
  const input = document.createElement("input");
  input.type = "range";
  const out = document.createElement("span");
  row.append(input, out);
  $("fields").append(row);
  sliderEls.set(def.key, { row, input, out, def });
  input.oninput = () => (out.textContent = Number(input.value).toFixed(def.digits));
  input.onchange = () => void applyFields(); // rebuild the ground when the slider is released
}
const speedInput = $<HTMLInputElement>("speed");
speedInput.min = String(LIMITS.speed_mps[0]);
speedInput.max = String(LIMITS.speed_mps[1]);
speedInput.step = "0.1";
speedInput.oninput = () => {
  const v = Number(speedInput.value);
  $("speed_v").textContent = v.toFixed(1);
  challenge.speed_mps = v;
  runner.command[0] = v; // live: no rebuild
  $<HTMLTextAreaElement>("json").value = JSON.stringify(challenge);
};

const groundSel = $<HTMLSelectElement>("ground");
(["flat", "stairs", "slope", "mountain", "rough"] as Ground[]).forEach((g) => groundSel.add(new Option(g, g)));
const dirSel = $<HTMLSelectElement>("direction");
dirSel.add(new Option("up", "up"));
dirSel.add(new Option("down", "down"));
groundSel.onchange = () => void applyFields();
dirSel.onchange = () => void applyFields();
$<HTMLInputElement>("seed").onchange = () => void applyFields();
$<HTMLInputElement>("note").onchange = () => void applyFields();
$("newSeed").onclick = () => {
  $<HTMLInputElement>("seed").value = String(Math.floor(Math.random() * 100000));
  void applyFields();
};

/** Make the controls show the current challenge (and hide the ones that do not apply). */
function showChallenge(changes: string[] = []) {
  groundSel.value = challenge.ground;
  dirSel.value = challenge.direction;
  dirSel.classList.toggle("hidden", challenge.ground !== "stairs" && challenge.ground !== "slope");
  for (const { row, input, out, def } of sliderEls.values()) {
    const [lo, hi] = rangeOf(def.key);
    input.min = String(lo);
    input.max = String(hi);
    input.step = String(def.step);
    input.value = String(challenge[def.key]);
    out.textContent = Number(challenge[def.key]).toFixed(def.digits);
    row.classList.toggle("hidden", !def.grounds.includes(challenge.ground));
  }
  speedInput.value = String(challenge.speed_mps);
  $("speed_v").textContent = challenge.speed_mps.toFixed(1);
  $<HTMLInputElement>("seed").value = String(challenge.seed);
  $("seedRow").classList.toggle("hidden", challenge.ground !== "rough" && challenge.ground !== "mountain");
  $<HTMLInputElement>("note").value = challenge.note;
  $<HTMLTextAreaElement>("json").value = JSON.stringify(challenge);
  $("changes").textContent = changes.length ? "Adjusted to the trained range: " + changes.join("; ") : "";
}

/** Read the controls into a challenge and rebuild the ground. */
async function applyFields() {
  const next: Record<string, unknown> = { ...challenge, ground: groundSel.value, direction: dirSel.value };
  for (const { input, def } of sliderEls.values()) next[def.key] = Number(input.value);
  next.seed = Number($<HTMLInputElement>("seed").value);
  next.note = $<HTMLInputElement>("note").value;
  await loadChallenge(next);
}

const presetSel = $<HTMLSelectElement>("preset");
Object.keys(PRESETS).forEach((name) => presetSel.add(new Option(name, name)));
$("loadPreset").onclick = () => void loadChallenge(PRESETS[presetSel.value]);

$("loadJson").onclick = () => {
  try {
    void loadChallenge(JSON.parse($<HTMLTextAreaElement>("json").value));
  } catch {
    $("changes").textContent = "That is not valid JSON.";
  }
};
$("copyJson").onclick = () => void navigator.clipboard?.writeText($<HTMLTextAreaElement>("json").value);

// ------------------------------------------------------------------ policy picker
const policySel = $<HTMLSelectElement>("policy");
manifest.versions.forEach((v) => policySel.add(new Option(v.label, v.id)));
policySel.value = manifest.default;
policySel.onchange = async () => {
  const wasRunning = running;
  setRunning(false);
  await idle();
  await loadPolicy(manifest.versions.find((v) => v.id === policySel.value)!);
  resetRobot(); // a new policy starts from the beginning, so old and new can be compared fairly
  if (wasRunning) setRunning(true);
};

// ------------------------------------------------------------------ run, shove, reset
$("run").onclick = () => {
  if (!(verdict && stopOnFail) && finishedAt === null) setRunning(!running);
};
$("reset").onclick = resetRobot;
$<HTMLInputElement>("stopOnFail").onchange = (e) => {
  stopOnFail = (e.target as HTMLInputElement).checked;
};
$("shove").onclick = () => {
  if (!running || shoveLeft > 0 || runner.time < nextShoveAllowed) return; // one push at a time
  shoveLeft = SHOVE_DECISIONS;
  nextShoveAllowed = runner.time + SHOVE_COOLDOWN_S;
  shoves.push({ t: Number(runner.time.toFixed(2)), force_n: SHOVE_FORCE_N });
};

async function catchUp() {
  busy = true;
  try {
    while (running && owed >= POLICY_DT) {
      owed -= POLICY_DT;
      body.data.xfrc_applied[6 * torsoId] = shoveLeft > 0 ? SHOVE_FORCE_N : 0; // a push on the torso, world x
      if (shoveLeft > 0) shoveLeft--;
      await runner.decide();
      const s = runner.status();
      if (!verdict) verdict = detector.check(runner.time, s.upright, s.height, challenge.speed_mps);
      if (goalX !== null && finishedAt === null && body.data.qpos[0] >= goalX) finishedAt = runner.time;
      if ((verdict && stopOnFail) || finishedAt !== null) {
        setRunning(false);
        body.data.xfrc_applied.fill(0);
      }
    }
    body.redraw();
  } catch (e) {
    setRunning(false);
    statusEl.textContent = `ERROR: ${e}`;
    document.title = "ERROR";
  } finally {
    busy = false;
  }
}

// ------------------------------------------------------------------ start
await loadPolicy(manifest.versions.find((v) => v.id === manifest.default) ?? manifest.versions[0]);
await loadChallenge(PRESETS["Flat ground"]);
presetSel.value = "Flat ground";
(window as unknown as { __app: unknown }).__app = {
  get runner() { return runner; },
  get body() { return body; },
  get challenge() { return challenge; },
  get shoves() { return shoves; },
  get verdict() { return verdict; },
  get finishedAt() { return finishedAt; },
  get detector() { return detector; },
  get goalX() { return goalX; },
  get policy() { return currentPolicy; },
};

let last = performance.now();
renderer.setAnimationLoop((now) => {
  const dt = (now - last) / 1000;
  last = now;
  if (running && !busy) {
    owed = Math.min(owed + dt, 0.1);
    void catchUp();
  }
  const s = runner.status();
  statusEl.textContent = verdict
    ? `FAILED (${REASON_TEXT[verdict.reason]}) at ${verdict.time.toFixed(1)} s, x = ${verdict.x.toFixed(2)} m. ${verdict.detail}` +
      (running ? " Still running." : "")
    : finishedAt !== null
      ? `Reached the end in ${finishedAt.toFixed(1)} s.`
      : running ? "running" : "paused";
  statusEl.className = verdict ? "fell" : finishedAt !== null ? "done" : "";
  const q = body.data.qpos;
  readout.textContent =
    `time    ${runner.time.toFixed(2)} s\n` +
    `height  ${s.height.toFixed(3)} m above ground\n` +
    `upright ${s.upright.toFixed(2)}\n` +
    `x, y, z ${q[0].toFixed(2)}, ${q[1].toFixed(2)}, ${q[2].toFixed(2)} m\n` +
    `shoves  ${shoves.length}`;

  const target = new THREE.Vector3(q[1], Math.max(q[2], 0.2), q[0]);
  camera.position.add(target.clone().sub(controls.target));
  controls.target.copy(target);
  controls.update();
  renderer.render(scene, camera);
});

addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
document.title = "READY";
