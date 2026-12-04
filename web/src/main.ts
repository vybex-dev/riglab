import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

// Scene, camera, renderer: the basic three.js trio
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xdde3ea);
const camera = new THREE.PerspectiveCamera(
  45,
  innerWidth / innerHeight,
  0.1,
  100,
);
camera.position.set(-5, 3, 10);
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
document.body.appendChild(renderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 2, 0);

// Lights and floor
scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2));
const sun = new THREE.DirectionalLight(0xffffff, 2);
sun.position.set(0, 20, 10);
scene.add(sun);
const floor = new THREE.Mesh(
  new THREE.PlaneGeometry(40, 40),
  new THREE.MeshStandardMaterial({ color: 0x999999 }),
);
floor.rotation.x = -Math.PI / 2;
scene.add(floor);

// Load the robot and make one button per animation clip
const panel = document.getElementById("panel")!;
let mixer: THREE.AnimationMixer | undefined;
let current: THREE.AnimationAction | undefined;

new GLTFLoader().load(
  import.meta.env.BASE_URL + "models/RobotExpressive.glb",
  (gltf) => {
    scene.add(gltf.scene);
    mixer = new THREE.AnimationMixer(gltf.scene);
    for (const clip of gltf.animations) {
      const btn = document.createElement("button");
      btn.textContent = clip.name;
      btn.onclick = () => {
        const next = mixer!.clipAction(clip);
        current?.fadeOut(0.3);
        next.reset().fadeIn(0.3).play();
        current = next;
      };
      panel.appendChild(btn);
    }
  },
);

const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  mixer?.update(clock.getDelta());
  controls.update();
  renderer.render(scene, camera);
});

addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
