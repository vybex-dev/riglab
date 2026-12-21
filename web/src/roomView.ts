// Room safety: the 3D view. Owns its own WebGL renderer and removes it completely on dispose(), so the
// Simulator's own view is not touched and nothing stays behind when the Room tab is left.
//
// Everything is drawn in MuJoCo axes inside the body's root group (x forward, y left, z up).
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { FOG_COLOR, createScanOverlay, skyTexture } from "./compareStage.ts";
import { PhysicsMeshView } from "./physicsMesh.ts";
import { pillarBoxes, railBoxes, slabZ } from "./roomFloors.ts";
import { KIND_COLOR, WALL_HEIGHT } from "./roomWorld.ts";
import type { RoomSim } from "./roomSim.ts";

export type RoomViewName = "room" | "top" | "chase";
export const ROOM_VIEWS: RoomViewName[] = ["room", "top", "chase"];

const mj = (x: number, y: number, z: number) => new THREE.Vector3(y, z, x);

export class RoomView {
  private readonly host: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(38, 1, 0.05, 250);
  private readonly controls: OrbitControls;
  private readonly sun = new THREE.DirectionalLight(0xffffff, 2.1);
  private readonly resize: ResizeObserver;
  private readonly sky: THREE.Texture;
  private readonly extras = new THREE.Group();
  private readonly disposables: { dispose(): void }[] = [];
  private sim: RoomSim | null = null;
  private meshView: PhysicsMeshView | null = null;
  private scan: ReturnType<typeof createScanOverlay> | null = null;
  private pathLine: THREE.Line | null = null;
  private showScan = true;
  private showPath = true;
  private view: RoomViewName = "room";
  private size = 8;
  private topH = 0;

  constructor(host: HTMLElement) {
    this.host = host;
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    host.prepend(this.renderer.domElement);

    this.sky = skyTexture();
    this.scene.background = this.sky;
    this.scene.fog = new THREE.Fog(FOG_COLOR, 35, 110);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a949e, 1.5));
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.camera.near = 0.5;
    this.sun.shadow.camera.far = 80;
    this.sun.shadow.intensity = 0.55;
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.02;
    this.scene.add(this.sun, this.sun.target);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enablePan = false;
    this.controls.minDistance = 1.3;
    this.controls.maxDistance = 60;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.03;

    this.resize = new ResizeObserver(() => this.fit());
    this.resize.observe(host);
    this.fit();
  }

  private fit() {
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    if (!w || !h) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  setSim(sim: RoomSim) {
    this.clearRoom();
    this.sim = sim;
    const { layout } = sim;
    this.meshView = new PhysicsMeshView(sim.rb.body);
    const root = this.meshView.root;
    this.scene.add(root);
    const plan = layout.floors;
    this.topH = plan ? plan.heights[plan.heights.length - 1] : 0;
    this.size = Math.max(layout.length, layout.width, this.topH * 1.4);

    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      const mat = m.material as THREE.Material;
      if (mat.opacity === 0) m.visible = false;
      else {
        m.receiveShadow = true;
        m.castShadow = !(m.geometry instanceof THREE.PlaneGeometry);
      }
    });

    const own = <T extends { dispose(): void }>(x: T): T => {
      this.disposables.push(x);
      return x;
    };
    const L = layout.length;
    const W = layout.width;

    const floor = new THREE.Mesh(own(new THREE.PlaneGeometry(L, W)), own(new THREE.MeshStandardMaterial({ color: 0xd9c9a8, roughness: 0.9 })));
    floor.position.set(L / 2, 0, 0.004);
    floor.receiveShadow = true;
    this.extras.add(floor);

    const wallH = WALL_HEIGHT + this.topH;
    const wallMat = own(new THREE.MeshStandardMaterial({ color: 0xf2f3f6, transparent: true, opacity: 0.35, roughness: 0.8 }));
    const t = 0.1;
    const wall = (cx: number, cy: number, sx: number, sy: number) => {
      const m = new THREE.Mesh(own(new THREE.BoxGeometry(sx, sy, wallH)), wallMat);
      m.position.set(cx, cy, wallH / 2);
      this.extras.add(m);
    };
    wall(L / 2, -W / 2 - t / 2, L + 2 * t, t);
    wall(L / 2, W / 2 + t / 2, L + 2 * t, t);
    wall(-t / 2, 0, t, W);
    wall(L + t / 2, 0, t, W);

    const inner = own(new THREE.MeshStandardMaterial({ color: layout.spec.map?.kind === "maze" ? 0x4f8a45 : 0x8d9299, roughness: 0.9 }));
    for (const r of layout.walls ?? []) {
      const m = new THREE.Mesh(own(new THREE.BoxGeometry(2 * r.hx, 2 * r.hy, WALL_HEIGHT)), inner);
      m.position.set(r.x, r.y, WALL_HEIGHT / 2);
      m.castShadow = true;
      this.extras.add(m);
    }

    const edge = own(new THREE.LineBasicMaterial({ color: 0x2a323b, transparent: true, opacity: 0.45 }));
    for (const it of layout.items) {
      const [r, g, b] = KIND_COLOR[it.kind].split(" ").map(Number);
      const geo = own(new THREE.BoxGeometry(2 * it.hx, 2 * it.hy, it.h));
      const m = new THREE.Mesh(geo, own(new THREE.MeshStandardMaterial({ color: new THREE.Color(r, g, b), roughness: 0.75 })));
      m.position.set(it.x, it.y, it.z0 + it.h / 2);
      m.castShadow = true;
      m.receiveShadow = true;
      m.add(new THREE.LineSegments(own(new THREE.EdgesGeometry(geo)), edge));
      this.extras.add(m);
    }

    const disc = (p: { x: number; y: number }, color: number, radius: number, z0 = 0) => {
      const m = new THREE.Mesh(own(new THREE.CircleGeometry(radius, 40)), own(new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.5 })));
      m.position.set(p.x, p.y, z0 + 0.008);
      this.extras.add(m);
    };
    const goalZ = slabZ(plan, layout.goalFloor);
    disc(layout.start, 0x2f6fe4, 0.32, 0);
    disc(layout.goal, 0x14804a, 0.5, goalZ);
    const pole = new THREE.Mesh(own(new THREE.CylinderGeometry(0.02, 0.02, 1.4, 8).rotateX(Math.PI / 2)), own(new THREE.MeshBasicMaterial({ color: 0x14804a })));
    pole.position.set(layout.goal.x, layout.goal.y, goalZ + 0.7);
    this.extras.add(pole);

    if (plan) {
      const railMat = own(new THREE.MeshStandardMaterial({ color: 0xd8dde3, transparent: true, opacity: 0.75, roughness: 0.55 }));
      for (const b of railBoxes(plan, W)) {
        const m = new THREE.Mesh(own(new THREE.BoxGeometry(2 * b.hx, 2 * b.hy, 2 * b.hz)), railMat);
        m.position.set(b.x, b.y, b.z);
        if (b.quat) m.quaternion.set(b.quat[1], b.quat[2], b.quat[3], b.quat[0]);
        m.castShadow = true;
        this.extras.add(m);
      }
      const pillarMat = own(new THREE.MeshStandardMaterial({ color: 0x7b746a, roughness: 0.7 }));
      for (const b of pillarBoxes(plan)) {
        const geo = own(new THREE.BoxGeometry(2 * b.hx, 2 * b.hy, 2 * b.hz));
        const m = new THREE.Mesh(geo, pillarMat);
        m.position.set(b.x, b.y, b.z);
        m.castShadow = true;
        m.receiveShadow = true;
        m.add(new THREE.LineSegments(own(new THREE.EdgesGeometry(geo)), edge));
        this.extras.add(m);
      }
    }

    const pts = layout.path.map((p, i) => new THREE.Vector3(p.x, p.y, (layout.pathZ[i] ?? 0) + 0.025));
    this.pathLine = new THREE.Line(own(new THREE.BufferGeometry().setFromPoints(pts)), own(new THREE.LineBasicMaterial({ color: 0x2f6fe4, transparent: true, opacity: 0.8 })));
    this.pathLine.visible = this.showPath;
    this.extras.add(this.pathLine);

    root.add(this.extras);
    this.scan = createScanOverlay(root);
    this.syncScan();

    const half = this.size / 2 + 1;
    const c = this.sun.shadow.camera;
    c.left = -half;
    c.right = half;
    c.top = half;
    c.bottom = -half;
    c.updateProjectionMatrix();
    this.setView(this.view);
  }

  private clearRoom() {
    this.meshView?.dispose();
    this.meshView = null;
    this.extras.removeFromParent();
    this.extras.clear();
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.scan = null;
    this.pathLine = null;
    this.sim = null;
  }

  setView(v: RoomViewName) {
    this.view = v;
    const layout = this.sim?.layout;
    if (!layout) return;
    const D = this.size * 0.95;
    const centre = mj(layout.length / 2, 0, Math.max(0.3, this.topH * 0.4));
    this.controls.target.copy(centre);
    if (v === "top") this.camera.position.copy(centre).add(new THREE.Vector3(0.001, 1.35 * D, -0.15 * D));
    else if (v === "room") this.camera.position.copy(centre).add(new THREE.Vector3(-0.35 * D, 0.85 * D, -0.85 * D));
    else {
      const p = this.sim!.pose;
      const behind = mj(p.x - Math.cos(p.yaw) * 3.2, p.y - Math.sin(p.yaw) * 3.2, p.z + 1.2);
      this.camera.position.copy(behind);
      this.controls.target.copy(mj(p.x, p.y, p.z + 0.15));
    }
    this.controls.update();
  }
  get currentView(): RoomViewName {
    return this.view;
  }

  setScanVisible(on: boolean) {
    this.showScan = on;
    this.syncScan();
  }
  setPathVisible(on: boolean) {
    this.showPath = on;
    if (this.pathLine) this.pathLine.visible = on;
  }
  private syncScan() {
    if (this.scan && this.sim) this.scan.sync(this.sim.runner.scanStarts, this.sim.runner.scanHits, this.showScan);
  }

  render() {
    const sim = this.sim;
    if (!sim) return;
    this.meshView?.sync();
    // when exploring, the blue line is where the robot has really been
    const trail = sim.explorer?.trail;
    if (trail && this.pathLine && trail.length !== this.pathLine.geometry.getAttribute("position")?.count) {
      this.pathLine.geometry.dispose();
      this.pathLine.geometry = new THREE.BufferGeometry().setFromPoints(trail.map((p) => new THREE.Vector3(p.x, p.y, 0.03)));
      this.pathLine.frustumCulled = false;
    }
    this.syncScan();
    if (this.view === "chase") {
      const q = sim.rb.body.data.qpos;
      const target = mj(q[0], q[1], Math.max(q[2], 0.4));
      this.camera.position.add(target.clone().sub(this.controls.target));
      this.controls.target.copy(target);
    }
    this.controls.update();
    const t = this.controls.target;
    this.sun.target.position.copy(t);
    this.sun.position.copy(t).add(new THREE.Vector3(this.size * 0.3, this.size * 0.9, this.size * 0.2));
    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.resize.disconnect();
    this.clearRoom();
    this.controls.dispose();
    this.sky.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }
}
