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
import { PhysicsBody, stageTheme } from "./physicsBody.ts";
import { PolicyRunner, type PolicySpec } from "./policyRunner.ts";
import { LIMITS, PRESETS, cleanChallenge, type Challenge, type Ground } from "./challenge.ts";
import { buildWorld } from "./terrain.ts";
import { FallDetector, type Verdict } from "./fallDetector.ts";
import { AiError, askAi } from "./askAi.ts";
import { challengeFromAnswer } from "./aiChallenge.ts";
import {
  REASON_TEXT, describeChallenge, describeCrash, downloadText, exportText, loadCrashes, parseImport, saveCrashes,
  type CrashRecord, type Frame,
} from "./crashLog.ts";

const base = import.meta.env.BASE_URL;
ort.env.wasm.wasmPaths = { wasm: base + "ort/ort-wasm-simd-threaded.wasm" };
ort.env.wasm.numThreads = 1; // GitHub Pages cannot send the headers that more threads need

const POLICY_DT = 0.02;
const SHOVE_DECISIONS = 5; // a shove lasts 5 decisions = 0.1 s
const SHOVE_FORCE_N = 120;
const SHOVE_COOLDOWN_S = 1.0; // simulated seconds; presses inside this window are ignored

type PolicyVersion = { id: string; label: string; file: string; card?: string };
type Shove = { t: number; force_n: number };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusEl = $("status");
const stage = $("stage");

// ------------------------------------------------------------------ scene
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xeef1f4);
stageTheme.floor = 0xd3d9df; // a pale, cool lab floor with a fine grid
stageTheme.gridMajor = 0xaab4be;
stageTheme.gridMinor = 0xc2cad2;
const camera = new THREE.PerspectiveCamera(40, 1, 0.05, 100);
camera.position.set(2.5, 1.5, 3.6);
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
stage.prepend(renderer.domElement);
/** The 3D view fills the stage area, whatever the page layout does around it. */
function fitStage() {
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  if (!w || !h) return;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
}
new ResizeObserver(fitStage).observe(stage);
fitStage();
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.4, 0);
scene.add(new THREE.HemisphereLight(0xffffff, 0x7d8791, 1.6));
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

// What the crash log needs from the current run:
let initialSpeed = 0.5; // the asked speed when the run started
let speedChanges: { t: number; speed_mps: number }[] = [];
let trace: Frame[] = []; // the last 2 seconds of poses, one per decision
const TRACE_SECONDS = 2;

let crashes: CrashRecord[] = loadCrashes();
/** Watching a saved crash: the saved poses are played back, no physics. */
let replay: { frames: Frame[]; startedAt: number; rate: number; label: string } | null = null;
/** Re-running a saved crash: same ground, same policy, same shoves and speed changes at the same times. */
let script: { record: CrashRecord; shoveIdx: number; speedIdx: number; matched: boolean | null } | null = null;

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
  trace = [];
  speedChanges = [];
  initialSpeed = challenge.speed_mps;
  body.data.xfrc_applied.fill(0);
  runner.reset();
  runner.command[0] = challenge.speed_mps;
  body.redraw();
}

/** Everything a crash replay or a later practice set needs, as one record. */
function addCrash(v: Verdict) {
  const round = (n: number) => Number(n.toFixed(4));
  const record: CrashRecord = {
    schema: 1,
    id: "crash-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
    created: new Date().toISOString(),
    policy: { id: currentPolicy.id, label: currentPolicy.label, file: currentPolicy.file },
    challenge: { ...challenge, speed_mps: initialSpeed },
    speed_changes: speedChanges.filter((c) => c.t <= v.time),
    shoves: shoves.filter((s) => s.t <= v.time),
    reason: v.reason,
    detail: v.detail,
    time: v.time,
    position: { x: v.x, y: v.y, z: v.z },
    last2s: trace.map((f) => ({ t: round(f.t), q: f.q.map(round) })),
  };
  crashes = saveCrashes([record, ...crashes]);
  renderCrashList(record.id);
}

/** Build the ground for `input` and put a fresh robot on it. */
async function loadChallenge(input: unknown) {
  setRunning(false);
  script = null;
  replay = null;
  lockControls();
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
  const t = Number(runner.time.toFixed(2));
  if (speedChanges.length && speedChanges[speedChanges.length - 1].t === t) speedChanges[speedChanges.length - 1].speed_mps = v;
  else speedChanges.push({ t, speed_mps: v });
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

// ---- words and photo: the AI fills the challenge; the person looks at it and presses Run
const aiStatus = $("aiStatus");
$("aiAsk").onclick = async () => {
  const button = $<HTMLButtonElement>("aiAsk");
  button.disabled = true;
  aiStatus.style.color = "";
  aiStatus.textContent = "Asking...";
  try {
    const answer = await askAi($<HTMLTextAreaElement>("aiText").value, $<HTMLInputElement>("aiPhoto").files?.[0] ?? null);
    const result = challengeFromAnswer(answer);
    if (!result.ok) throw new AiError(result.reason);
    await loadChallenge(result.challenge); // sliders and ground are set; nothing runs yet
    $("changes").textContent = result.changes.length ? "Scaled and adjusted: " + result.changes.join("; ") : "";
    aiStatus.textContent = "Done. Check the sliders, then press Run.";
  } catch (e) {
    aiStatus.style.color = "var(--fall)";
    aiStatus.textContent =
      (e instanceof AiError ? e.message : "Something went wrong.") + " You can pick a ready-made challenge below instead.";
    presetSel.focus();
  } finally {
    button.disabled = false;
  }
};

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
  script = null;
  replay = null;
  lockControls();
  setRunning(false);
  await idle();
  await loadPolicy(manifest.versions.find((v) => v.id === policySel.value)!);
  resetRobot(); // a new policy starts from the beginning, so old and new can be compared fairly
  if (wasRunning) setRunning(true);
};

// ------------------------------------------------------------------ run, shove, reset
$("run").onclick = () => {
  if (replay) return;
  if (!(verdict && stopOnFail) && finishedAt === null && !(script && script.matched !== null)) setRunning(!running);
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
$("shove").onclick = () => {
  if (script || replay || !running || shoveLeft > 0 || runner.time < nextShoveAllowed) return; // one push at a time
  shoveLeft = SHOVE_DECISIONS;
  nextShoveAllowed = runner.time + SHOVE_COOLDOWN_S;
  shoves.push({ t: Number(runner.time.toFixed(2)), force_n: SHOVE_FORCE_N });
};

async function catchUp() {
  busy = true;
  try {
    while (running && owed >= POLICY_DT) {
      owed -= POLICY_DT;
      if (script) applyScript();
      body.data.xfrc_applied[6 * torsoId] = shoveLeft > 0 ? SHOVE_FORCE_N : 0; // a push on the torso, world x
      if (shoveLeft > 0) shoveLeft--;
      await runner.decide();
      trace.push({ t: runner.time, q: Array.from(body.data.qpos.slice(0, body.model.nq)) });
      while (trace.length > 1 && trace[0].t < runner.time - TRACE_SECONDS - 1e-6) trace.shift();
      const s = runner.status();
      if (!verdict) {
        verdict = detector.check(runner.time, s.upright, s.height, challenge.speed_mps);
        if (verdict && !script) addCrash(verdict); // only real runs are logged, never re-runs
      }
      if (goalX !== null && finishedAt === null && body.data.qpos[0] >= goalX) finishedAt = runner.time;
      if (script && script.matched === null) {
        if (verdict) script.matched = verdict.reason === script.record.reason && Math.abs(verdict.time - script.record.time) < 0.05;
        else if (finishedAt !== null || runner.time > script.record.time + 3) script.matched = false;
      }
      if ((verdict && (stopOnFail || script)) || finishedAt !== null || (script && script.matched !== null)) {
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

// ------------------------------------------------------------------ the crash log: list, watch, re-run, export
function applyScript() {
  if (!script) return;
  const rec = script.record;
  const t = runner.time + 1e-6;
  while (script.speedIdx < rec.speed_changes.length && rec.speed_changes[script.speedIdx].t <= t) {
    const v = rec.speed_changes[script.speedIdx++].speed_mps;
    challenge.speed_mps = v;
    runner.command[0] = v;
  }
  while (script.shoveIdx < rec.shoves.length && rec.shoves[script.shoveIdx].t <= t) {
    const sh = rec.shoves[script.shoveIdx++];
    shoveLeft = SHOVE_DECISIONS;
    shoves.push({ ...sh });
  }
}

/** While a re-run or a replay is on, the controls that would change it are switched off. */
function lockControls() {
  const locked = script !== null || replay !== null;
  $<HTMLInputElement>("speed").disabled = locked;
  $<HTMLButtonElement>("shove").disabled = locked;
}

const crashList = $<HTMLSelectElement>("crashList");
const selectedCrash = () => crashes.find((c) => c.id === crashList.value) ?? null;

function renderCrashList(select?: string) {
  const keep = select ?? crashList.value;
  crashList.replaceChildren();
  crashes.forEach((c, i) => crashList.add(new Option(`#${crashes.length - i}   ${describeChallenge(c.challenge)} at ${c.time.toFixed(1)} s`, c.id)));
  if (crashes.some((c) => c.id === keep)) crashList.value = keep;
  else if (crashes.length) crashList.selectedIndex = 0;
  $("crashCount").textContent = crashes.length ? `${crashes.length} saved on this device` : "No crashes yet. Make it fall and it shows up here.";
  showCrashInfo();
}
function showCrashInfo() {
  const c = selectedCrash();
  $("crashInfo").textContent = c
    ? `${REASON_TEXT[c.reason]}. ${c.detail}\n${c.policy.label} | seed ${c.challenge.seed} | ${c.shoves.length} shove(s) | x = ${c.position.x.toFixed(2)} m | ${new Date(c.created).toLocaleString()}`
    : "";
}
crashList.onchange = showCrashInfo;

async function watchCrash() {
  const c = selectedCrash();
  if (!c || !c.last2s.length) return;
  setRunning(false);
  await idle();
  if (challenge.ground !== c.challenge.ground || JSON.stringify({ ...challenge, speed_mps: 0, note: "" }) !== JSON.stringify({ ...c.challenge, speed_mps: 0, note: "" })) await loadChallenge(c.challenge);
  script = null;
  verdict = null;
  finishedAt = null;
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
    $("crashInfo").textContent = `This crash was made with policy "${c.policy.id}", which is not in this app's policy list, so it cannot be re-run.`;
    return;
  }
  setRunning(false);
  await idle();
  if (currentPolicy.id !== version.id) {
    await loadPolicy(version);
    policySel.value = version.id;
  }
  await loadChallenge(c.challenge); // rebuilds the same ground from the saved seed and resets the robot
  script = { record: c, shoveIdx: 0, speedIdx: 0, matched: null };
  lockControls();
  setRunning(true);
}

$("watchCrash").onclick = () => void watchCrash();
$("rerunCrash").onclick = () => void rerunCrash();
$("deleteCrash").onclick = () => {
  const id = crashList.value;
  crashes = saveCrashes(crashes.filter((c) => c.id !== id));
  renderCrashList();
};
$("clearCrashes").onclick = () => {
  if (crashes.length && confirm(`Delete all ${crashes.length} saved crashes from this device?`)) {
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
    $("crashInfo").textContent = `Imported ${fresh.length} crash(es)` + (skipped ? `, skipped ${skipped} that were not valid` : "") + ".";
  } catch {
    $("crashInfo").textContent = "That file is not a riglab crash export.";
  }
  importFile.value = "";
};
renderCrashList();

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
  get crashes() { return crashes; },
  get script() { return script; },
  get replay() { return replay; },
  watchCrash, rerunCrash, addCrash, exportText: () => exportText(crashes),
};

let last = performance.now();
renderer.setAnimationLoop((now) => {
  const dt = (now - last) / 1000;
  last = now;
  if (running && !busy) {
    owed = Math.min(owed + dt, 0.1);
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
  const s = runner.status();
  statusEl.textContent = replay
    ? `Replaying the last 2 s: ${replay.label}`
    : script && script.matched !== null
      ? script.matched
        ? `Re-run reproduced the crash: ${REASON_TEXT[verdict!.reason]} at ${verdict!.time.toFixed(1)} s (saved: ${script.record.time.toFixed(1)} s).`
        : verdict
          ? `Re-run crashed differently: ${REASON_TEXT[verdict.reason]} at ${verdict.time.toFixed(1)} s (saved: ${REASON_TEXT[script.record.reason]} at ${script.record.time.toFixed(1)} s).`
          : `Re-run did NOT crash (saved: ${REASON_TEXT[script.record.reason]} at ${script.record.time.toFixed(1)} s).`
      : verdict
    ? `FAILED (${REASON_TEXT[verdict.reason]}) at ${verdict.time.toFixed(1)} s, x = ${verdict.x.toFixed(2)} m. ${verdict.detail}` +
      (running ? " Still running." : "")
    : finishedAt !== null
      ? `Reached the end in ${finishedAt.toFixed(1)} s.`
      : running ? "running" : "paused";
  statusEl.className = replay ? "" : script && script.matched !== null ? (script.matched ? "fell" : "done") : verdict ? "fell" : finishedAt !== null ? "done" : "";
  const q = body.data.qpos;
  $("t_time").textContent = runner.time.toFixed(2);
  $("t_height").textContent = s.height.toFixed(3);
  $("t_upright").textContent = s.upright.toFixed(2);
  $("t_x").textContent = q[0].toFixed(2);
  $("t_shoves").textContent = String(shoves.length);

  const target = new THREE.Vector3(q[1], Math.max(q[2], 0.2), q[0]);
  camera.position.add(target.clone().sub(controls.target));
  controls.target.copy(target);
  controls.update();
  renderer.render(scene, camera);
});

document.documentElement.dataset.ready = "1"; // tests wait for this
