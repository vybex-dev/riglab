// Phase 1, step 8d-3: the policy drives the MuJoCo body in the browser, and you watch it.
// Open /policy_run.html while `npm run dev` is running.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import * as ort from "onnxruntime-web/wasm";
import { PhysicsBody } from "./physicsBody.ts";
import { PolicyRunner, type PolicySpec } from "./policyRunner.ts";

const base = import.meta.env.BASE_URL;
ort.env.wasm.wasmPaths = { wasm: base + "ort/ort-wasm-simd-threaded.wasm" };
ort.env.wasm.numThreads = 1; // GitHub Pages cannot send the headers that more threads need

// --- when do we say "it fell"? (A first rough rule; Phase 4 builds the real fall detector.) ---
const FELL_UPRIGHT = 0.7; // uprightness below this = tilted more than about 45 degrees
const FELL_HEIGHT = 0.25; // torso lower than this (it starts at 0.35) = collapsed
const POLICY_DT = 0.02; // one decision every 20 ms (50 Hz), from policy_spec.json
const SHOVE_FORCE_N = 120; // a push on the torso from behind...
const SHOVE_DECISIONS = 5; // ...lasting 5 decisions = 0.1 s

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusEl = $("status");
const readout = $("readout");
const checkEl = $("check");

// --- the three.js scene (same set-up as body.ts) ---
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

// --- load everything: the body, the policy's description, the policy itself ---
const body = await PhysicsBody.load(base + "models/riglab.xml");
scene.add(body.root);
const spec = (await (await fetch(base + "models/policy_spec.json")).json()) as PolicySpec;
const session = await ort.InferenceSession.create(base + "models/policy.onnx", { executionProviders: ["wasm"] });
const inName = session.inputNames[0];
const outName = session.outputNames[0];
const infer = async (obs: Float32Array) => {
  const result = await session.run({ [inName]: new ort.Tensor("float32", obs, [1, obs.length]) });
  return result[outName].data as Float32Array;
};
const runner = new PolicyRunner(body.mujoco, body.model, body.data, spec, infer);
const torsoId = body.bodyId("torso");

// --- self-check: do the browser's 153 inputs match the ones Python saved? ---
async function selfCheck() {
  const ref = (await (await fetch(base + "models/onnx_reference.json")).json()) as {
    cases: { name: string; obs: number[] }[];
  };
  const commands = [[0, 0, 0], [0.5, 0, 0]]; // reference cases 0 and 1 are the default pose with these commands
  const lines: string[] = [];
  let worst = 0;
  commands.forEach((cmd, i) => {
    runner.reset();
    runner.command[0] = cmd[0];
    runner.command[1] = cmd[1];
    runner.command[2] = cmd[2];
    const obs = runner.buildObservation();
    let diff = 0;
    obs.forEach((v, k) => (diff = Math.max(diff, Math.abs(v - ref.cases[i].obs[k]))));
    worst = Math.max(worst, diff);
    lines.push(`inputs vs Python, "${ref.cases[i].name}": ${diff.toExponential(1)}`);
  });
  const pass = worst < 1e-4;
  lines.push(pass ? "INPUT CHECK PASS" : "INPUT CHECK FAIL: the browser builds different inputs than Python");
  checkEl.textContent = lines.join("\n");
  runner.reset();
  return pass;
}
const inputsOk = await selfCheck();

// --- controls ---
let running = false;
let fell = false;
let shoveLeft = 0;
const runButton = $<HTMLButtonElement>("run");
function setRunning(on: boolean) {
  running = on;
  runButton.textContent = on ? "Pause" : "Run policy";
}
runButton.onclick = () => {
  if (fell) return; // press Reset first
  setRunning(!running);
};
$("shove").onclick = () => (shoveLeft = SHOVE_DECISIONS);
$("reset").onclick = () => {
  setRunning(false);
  fell = false;
  shoveLeft = 0;
  body.data.xfrc_applied.fill(0);
  runner.reset();
  body.redraw();
};
[0, 1, 2].forEach((i) => {
  const slider = $<HTMLInputElement>(`cmd${i}`);
  slider.oninput = () => {
    runner.command[i] = Number(slider.value);
    $(`v${i}`).textContent = Number(slider.value).toFixed(1);
  };
});

// --- the loop ---
let busy = false; // the policy answers asynchronously; never start a second round while one is running
let owed = 0; // real time not yet simulated
async function catchUp() {
  busy = true;
  try {
    while (running && owed >= POLICY_DT) {
      owed -= POLICY_DT;
      if (shoveLeft > 0) {
        body.data.xfrc_applied[6 * torsoId] = SHOVE_FORCE_N; // force on the torso, world x
        shoveLeft--;
      } else {
        body.data.xfrc_applied[6 * torsoId] = 0;
      }
      await runner.decide();
      const s = runner.status();
      if (s.upright < FELL_UPRIGHT || s.height < FELL_HEIGHT) {
        fell = true;
        setRunning(false);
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

let last = performance.now();
renderer.setAnimationLoop((now) => {
  const dt = (now - last) / 1000;
  last = now;
  if (running && !busy) {
    owed = Math.min(owed + dt, 0.1); // never try to catch up more than 0.1 s
    void catchUp();
  }
  const s = runner.status();
  statusEl.textContent = !inputsOk
    ? "Inputs do not match Python (see below)"
    : fell
      ? `FELL at ${runner.time.toFixed(1)} s. Press Reset.`
      : running
        ? "running"
        : "paused";
  statusEl.className = fell ? "fell" : "";
  readout.textContent =
    `time    ${runner.time.toFixed(2)} s\n` +
    `height  ${s.height.toFixed(3)} m   (starts at 0.354)\n` +
    `upright ${s.upright.toFixed(2)}     (1 = straight up)\n` +
    `x, y    ${body.data.qpos[0].toFixed(2)}, ${body.data.qpos[1].toFixed(2)} m`;

  // Keep the robot in view: move the camera by the same amount as the robot moved.
  // MuJoCo (x, y, z) is three.js (y, z, x); the robot's middle is about 0.4 m above the floor.
  const q = body.data.qpos;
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

// For automated checks only.
(window as unknown as { __runner: PolicyRunner }).__runner = runner;
document.title = inputsOk ? "READY" : "INPUT-MISMATCH";
