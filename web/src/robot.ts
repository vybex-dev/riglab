// Phase 1, step 6c: the cartoon robot follows the MuJoCo physics body.
//   Pose mode   : the robot hangs in the air and you move ONE joint at a time with sliders.
//   Physics mode: same as step 6b, but the cartoon is drawn too.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { PhysicsBody } from "./physicsBody.ts";
import { VisualRobot } from "./visualRobot.ts";

const POSE_LIFT = 0.4; // metres: in pose mode the robot hangs this far above its rest height

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xdde3ea);
const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.05, 50);
camera.position.set(1.7, 1.2, 2.6); // three.js axes: x left, y up, z forward (the robot faces +z)
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
document.body.appendChild(renderer.domElement);
// Slide the picture right so the robot is not hidden behind the control panel.
const PANEL_SHIFT = -200;
const fixView = () => camera.setViewOffset(innerWidth, innerHeight, PANEL_SHIFT, 0, innerWidth, innerHeight);
fixView();
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.7, 0);

scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2));
const sun = new THREE.DirectionalLight(0xffffff, 2);
sun.position.set(2, 5, 3);
scene.add(sun);

const base = import.meta.env.BASE_URL;
const physics = await PhysicsBody.load(base + "models/riglab.xml");
scene.add(physics.root);
physics.root.visible = false; // the physics boxes are hidden until you tick "physics body"
const robot = await VisualRobot.load(base + "models/RobotExpressive.glb", physics);
scene.add(robot.root);

// ---- controls
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const readout = $("readout");
const runButton = $<HTMLButtonElement>("run");
const sliders: { input: HTMLInputElement; label: HTMLSpanElement; adr: number }[] = [];
let mode: "pose" | "physics" = "pose";
let running = false;

for (const j of physics.joints()) {
  const row = document.createElement("div");
  row.className = "joint";
  const name = document.createElement("span");
  name.textContent = j.name.replace("_joint", "");
  const input = document.createElement("input");
  input.type = "range";
  input.min = String(j.lo);
  input.max = String(j.hi);
  input.step = "0.005";
  input.value = "0";
  const label = document.createElement("span");
  row.append(name, input, label);
  $("joints").append(row);
  const s = { input, label, adr: j.adr };
  sliders.push(s);
  input.oninput = () => {
    if (mode === "pose") physics.setJoint(s.adr, Number(input.value));
    showAngles();
  };
}

function showAngles() {
  for (const s of sliders) s.label.textContent = `${((Number(s.input.value) * 180) / Math.PI).toFixed(0)}°`;
}

function resetAll() {
  running = false;
  runButton.textContent = "Run physics";
  physics.reset(mode === "pose" ? POSE_LIFT : 0);
  for (const s of sliders) s.input.value = "0";
  showAngles();
}

function setMode(m: "pose" | "physics") {
  mode = m;
  runButton.disabled = m === "pose";
  for (const s of sliders) s.input.disabled = m === "physics";
  resetAll();
}

document.querySelectorAll<HTMLInputElement>('input[name="mode"]').forEach((r) => {
  r.onchange = () => setMode(r.value as "pose" | "physics");
});
runButton.onclick = () => {
  running = !running;
  runButton.textContent = running ? "Pause" : "Run physics";
};
$("reset").onclick = resetAll;
$("zero").onclick = () => {
  for (const s of sliders) {
    s.input.value = "0";
    if (mode === "pose") physics.setJoint(s.adr, 0);
  }
  showAngles();
};
$<HTMLInputElement>("showRobot").onchange = (e) => (robot.root.visible = (e.target as HTMLInputElement).checked);
$<HTMLInputElement>("showBody").onchange = (e) => (physics.root.visible = (e.target as HTMLInputElement).checked);

setMode("pose");

// ---- main loop
let last = performance.now();
renderer.setAnimationLoop((now) => {
  const dt = (now - last) / 1000;
  last = now;
  if (mode === "physics" && running) physics.advance(dt);
  robot.update();
  const s = physics.stats();
  readout.textContent =
    `time ${s.time.toFixed(2)} s   torso height ${s.height.toFixed(3)} m   uprightness ${s.upright.toFixed(2)}\n` +
    `rest alignment ${(robot.restMismatch * 1000).toFixed(2)} mm\n` +
    `cartoon drift from physics ${(robot.maxDrift() * 1000).toFixed(2)} mm`;
  readout.style.whiteSpace = "pre";
  controls.update();
  renderer.render(scene, camera);
});

addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight;
  fixView();
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// For automated checks only.
(window as unknown as Record<string, unknown>).__riglab = { physics, robot, sliders, setMode };
document.title = "READY";
