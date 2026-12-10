// Landing page 3D showcase: renders the 3D RobotExpressive humanoid walking across a
// height-colored 3D terrain loop (flat, stairs, slope, rough ground) with the 105 blue height-scan rays.
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { FOG_COLOR, skyTexture } from "./compareStage.ts";

const canvas = document.getElementById("stage") as HTMLCanvasElement | null;
const label = document.getElementById("lab");
if (canvas) {
  const base = import.meta.env.BASE_URL;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Course height profile (metres along z, repeating every PERIOD m)
  const PERIOD = 32;
  const segments: { z0: number; z1: number; name: string; fn: (zLocal: number) => number }[] = [
    { z0: 0, z1: 4, name: "flat ground", fn: () => 0 },
    { z0: 4, z1: 8.5, name: "stairs, going up", fn: (u) => Math.min(6, Math.floor(u / 0.75) + 1) * 0.1 },
    { z0: 8.5, z1: 10.5, name: "flat plateau", fn: () => 0.6 },
    { z0: 10.5, z1: 15, name: "stairs, going down", fn: (u) => 0.6 - Math.min(6, Math.floor(u / 0.75) + 1) * 0.1 },
    { z0: 15, z1: 17, name: "flat ground", fn: () => 0 },
    { z0: 17, z1: 21.5, name: "slope, going up", fn: (u) => (u / 4.5) * 0.75 },
    { z0: 21.5, z1: 26, name: "slope, going down", fn: (u) => 0.75 * (1 - u / 4.5) },
    { z0: 26, z1: 30, name: "rough rocky ground", fn: (u) => 0.045 * Math.sin(u * 3.7) + 0.03 * Math.cos(u * 7.1) },
    { z0: 30, z1: 32, name: "flat ground", fn: () => 0 },
  ];

  const terrainInfo = (zWorld: number) => {
    const z = ((zWorld % PERIOD) + PERIOD) % PERIOD;
    for (const s of segments) {
      if (z >= s.z0 && z < s.z1) return { y: s.fn(z - s.z0), name: s.name };
    }
    return { y: 0, name: "flat ground" };
  };

  const scene = new THREE.Scene();
  scene.background = skyTexture();
  scene.fog = new THREE.Fog(FOG_COLOR, 8, 28);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a949e, 1.55));
  const sun = new THREE.DirectionalLight(0xffffff, 2.0);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.camera.left = -4;
  sun.shadow.camera.right = 4;
  sun.shadow.camera.top = 4;
  sun.shadow.camera.bottom = -4;
  sun.shadow.bias = -0.0005;
  scene.add(sun, sun.target);

  const camera = new THREE.PerspectiveCamera(38, 2, 0.05, 80);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  // Build tiled 3D terrain ribbon (-16 m to +64 m) coloured by height
  const Z_MIN = -16;
  const Z_MAX = 64;
  const NZ = 360;
  const NX = 14;
  const HALF_W = 2.2;
  const pos = new Float32Array(NZ * NX * 3);
  const col = new Float32Array(NZ * NX * 3);
  const cLow = new THREE.Color(0x637180);
  const cMid = new THREE.Color(0x8e918a);
  const cHigh = new THREE.Color(0xd29c60);
  const tmpC = new THREE.Color();

  for (let iz = 0; iz < NZ; iz++) {
    const z = Z_MIN + ((Z_MAX - Z_MIN) * iz) / (NZ - 1);
    const { y } = terrainInfo(z);
    for (let ix = 0; ix < NX; ix++) {
      const x = -HALF_W + (2 * HALF_W * ix) / (NX - 1);
      const k = 3 * (iz * NX + ix);
      const roughRipple = Math.abs(y) > 0.001 && Math.abs(y) < 0.09 ? 0.025 * Math.sin(ix * 1.9 + iz * 0.8) : 0;
      const h = y + roughRipple;
      pos[k] = x;
      pos[k + 1] = h;
      pos[k + 2] = z;
      const t = Math.min(1, Math.max(0, (h + 0.05) / 0.85));
      if (t < 0.45) tmpC.copy(cLow).lerp(cMid, t / 0.45);
      else tmpC.copy(cMid).lerp(cHigh, (t - 0.45) / 0.55);
      col[k] = tmpC.r;
      col[k + 1] = tmpC.g;
      col[k + 2] = tmpC.b;
    }
  }
  const idx: number[] = [];
  for (let iz = 0; iz < NZ - 1; iz++)
    for (let ix = 0; ix < NX - 1; ix++) {
      const a = iz * NX + ix;
      idx.push(a, a + NX, a + 1, a + 1, a + NX, a + NX + 1);
    }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  const terrainMesh = new THREE.Mesh(
    geo,
    new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.86 }),
  );
  terrainMesh.receiveShadow = true;
  scene.add(terrainMesh);

  // Subtle floor grid below
  const grid = new THREE.GridHelper(100, 120, 0xb4bdc6, 0xc9d0d7);
  grid.position.set(0, -0.08, 20);
  scene.add(grid);

  // 105 blue height-scan rays (15 x 7 at 10 cm spacing, matching policy_spec.json)
  const rayCount = 15 * 7;
  const rayPos = new Float32Array(rayCount * 6);
  const dotPos = new Float32Array(rayCount * 3);
  const rayGeo = new THREE.BufferGeometry();
  rayGeo.setAttribute("position", new THREE.BufferAttribute(rayPos, 3));
  const dotGeo = new THREE.BufferGeometry();
  dotGeo.setAttribute("position", new THREE.BufferAttribute(dotPos, 3));
  const scanLines = new THREE.LineSegments(rayGeo, new THREE.LineBasicMaterial({ color: 0x2f6fe4, transparent: true, opacity: 0.42 }));
  const scanDots = new THREE.Points(dotGeo, new THREE.PointsMaterial({ color: 0x2f6fe4, size: 0.036 }));
  scanLines.frustumCulled = false; // positions change every frame; the cached bounding sphere would go stale
  scanDots.frustumCulled = false;
  scene.add(scanLines, scanDots);

  // Robot group + GLTF walk animation (falls back cleanly if offline)
  const robotAnchor = new THREE.Group();
  scene.add(robotAnchor);
  let mixer: THREE.AnimationMixer | null = null;
  new GLTFLoader().load(base + "models/RobotExpressive.glb", (gltf) => {
    const model = gltf.scene;
    model.scale.setScalar(0.26898);
    model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) {
        m.castShadow = true;
        m.receiveShadow = true;
      }
    });
    robotAnchor.add(model);
    const walkClip = gltf.animations.find((a) => a.name === "Walking") ?? gltf.animations[0];
    if (walkClip) {
      mixer = new THREE.AnimationMixer(model);
      const act = mixer.clipAction(walkClip);
      act.timeScale = 1.25;
      act.play();
    }
  });

  function resize() {
    const r = canvas!.getBoundingClientRect();
    if (!r.width || !r.height) return;
    camera.aspect = r.width / r.height;
    camera.updateProjectionMatrix();
    renderer.setSize(r.width, r.height, false);
  }
  new ResizeObserver(resize).observe(canvas);
  resize();

  let zRobot = 5.2;
  let ySmooth = terrainInfo(zRobot).y;
  let last = performance.now();
  let visible = true;

  function renderFrame(dt: number) {
    if (!still) zRobot += dt * 0.72;
    if (zRobot > PERIOD + 4) zRobot -= PERIOD;

    const info = terrainInfo(zRobot);
    ySmooth += (info.y - ySmooth) * Math.min(1, dt * 10);
    robotAnchor.position.set(0, ySmooth, zRobot);
    mixer?.update(dt);

    // Update 105 blue ground-scan rays
    const torsoY = ySmooth + 0.45;
    let k = 0;
    for (let ix = 0; ix < 15; ix++) {
      const dz = -0.7 + ix * 0.1;
      for (let iy = 0; iy < 7; iy++) {
        const dx = -0.3 + iy * 0.1;
        const gz = zRobot + dz;
        const gy = terrainInfo(gz).y;
        rayPos[6 * k + 0] = dx;
        rayPos[6 * k + 1] = torsoY;
        rayPos[6 * k + 2] = gz;
        rayPos[6 * k + 3] = dx;
        rayPos[6 * k + 4] = gy;
        rayPos[6 * k + 5] = gz;
        dotPos[3 * k + 0] = dx;
        dotPos[3 * k + 1] = gy + 0.005;
        dotPos[3 * k + 2] = gz;
        k++;
      }
    }
    rayGeo.attributes.position.needsUpdate = true;
    dotGeo.attributes.position.needsUpdate = true;

    const target = new THREE.Vector3(0, ySmooth + 0.45, zRobot + 0.6);
    camera.position.set(-3.4, ySmooth + 1.85, zRobot - 2.3);
    camera.lookAt(target);
    sun.target.position.copy(target);
    sun.position.set(target.x + 2.5, target.y + 4.5, target.z + 2.5);
    renderer.render(scene, camera);

    if (label) label.innerHTML = `<b>Ground:</b> ${info.name}`;
  }

  if (still) {
    renderFrame(0);
  } else {
    new IntersectionObserver((entries) => {
      visible = entries[0].isIntersecting;
    }).observe(canvas);
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (visible) renderFrame(dt);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
}
