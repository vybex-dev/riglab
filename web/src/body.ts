// Phase 1, step 6b: the physics body, drawn in three.js and driven by MuJoCo.
// "Run physics" = same as `view_body.py --drop`: motors hold angle 0, nothing balances, it topples.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { PhysicsBody } from "./physicsBody.ts";

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xdde3ea);
const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.05, 50);
camera.position.set(1.6, 1.3, 2.4); // three.js axes: x left, y up, z forward (the robot faces +z)
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
document.body.appendChild(renderer.domElement);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.55, 0);

scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2));
const sun = new THREE.DirectionalLight(0xffffff, 2);
sun.position.set(2, 5, 3);
scene.add(sun);

const body = await PhysicsBody.load(import.meta.env.BASE_URL + "models/riglab.xml");
scene.add(body.root);

const readout = document.getElementById("readout")!;
const runButton = document.getElementById("run")!;
let running = false;
runButton.onclick = () => {
  running = !running;
  runButton.textContent = running ? "Pause" : "Run physics";
};
document.getElementById("reset")!.onclick = () => {
  running = false;
  runButton.textContent = "Run physics";
  body.reset();
};

let lastTime = performance.now();
renderer.setAnimationLoop((now) => {
  const dt = (now - lastTime) / 1000;
  lastTime = now;
  if (running) body.advance(dt);
  const s = body.stats();
  readout.textContent = `time ${s.time.toFixed(2)} s   torso height ${s.height.toFixed(3)} m   uprightness ${s.upright.toFixed(2)}`;
  controls.update();
  renderer.render(scene, camera);
});

addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// For automated checks only.
(window as unknown as { __body: PhysicsBody }).__body = body;
document.title = "READY";
