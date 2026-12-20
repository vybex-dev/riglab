// Optional 3D preview stage, camera presets, and adaptive render loop for Auto agent.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { stageTheme, type PhysicsBody } from "./physicsBody.ts";
import type { PolicyRunner } from "./policyRunner.ts";
import type { Challenge } from "./challenge.ts";
import { FOG_COLOR, VIEWS, addCourseMarkers, skyTexture, type ViewName } from "./compareStage.ts";

export class AgentStage {
  readonly stageEl: HTMLElement;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(38, 1, 0.05, 100);
  readonly renderer: THREE.WebGLRenderer | null = null;
  readonly controls: OrbitControls | null = null;
  readonly sun = new THREE.DirectionalLight(0xffffff, 2.1);
  readonly idleGrid = new THREE.Group();
  private readonly ro: ResizeObserver;
  private tween: { from: THREE.Spherical; to: THREE.Spherical; t0: number } | null = null;
  private readonly reduceMotion: boolean;
  private renderCost = 0;
  private lastRenderEnd = 0;

  constructor(
    stageEl: HTMLElement,
    reduceMotion: boolean,
    getLive: () => { body: PhysicsBody; runner: PolicyRunner } | null,
    isPreviewOn: () => boolean,
  ) {
    this.stageEl = stageEl;
    this.reduceMotion = reduceMotion;
    this.scene.background = skyTexture();
    this.scene.fog = new THREE.Fog(FOG_COLOR, 9, 34);
    stageTheme.floor = 0xd5dbe1;
    stageTheme.gridMajor = 0xb4bdc6;
    stageTheme.gridMinor = 0xc9d0d7;
    this.camera.position.copy(new THREE.Vector3(0, 0.4, 0).add(VIEWS.angle));

    try {
      const r = new THREE.WebGLRenderer({ antialias: true });
      r.setPixelRatio(Math.min(devicePixelRatio, 2));
      r.shadowMap.enabled = true;
      r.shadowMap.type = THREE.PCFShadowMap;
      stageEl.prepend(r.domElement);
      const c = new OrbitControls(this.camera, r.domElement);
      c.enablePan = false;
      c.minDistance = 1.3;
      c.maxDistance = 9;
      c.maxPolarAngle = Math.PI / 2 - 0.03;
      c.target.set(0, 0.4, 0);
      c.addEventListener("start", () => {
        this.tween = null;
      });
      this.renderer = r;
      this.controls = c;
    } catch {
      this.renderer = null;
    }

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a949e, 1.5));
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.camera.left = -3.2;
    this.sun.shadow.camera.right = 3.2;
    this.sun.shadow.camera.top = 3.2;
    this.sun.shadow.camera.bottom = -3.2;
    this.sun.shadow.camera.near = 0.5;
    this.sun.shadow.camera.far = 16;
    this.sun.shadow.intensity = 0.55;
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.02;
    this.sun.position.set(2.4, 5.4, 3);
    this.scene.add(this.sun, this.sun.target);

    const idleFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: stageTheme.floor }),
    );
    idleFloor.receiveShadow = true;
    this.idleGrid.add(idleFloor);
    this.idleGrid.add(
      new THREE.GridHelper(60, 120, stageTheme.gridMajor, stageTheme.gridMinor).translateY(0.001),
    );
    this.scene.add(this.idleGrid);

    this.ro = new ResizeObserver(() => this.fit());
    this.ro.observe(stageEl);
    this.fit();

    this.renderer?.setAnimationLoop((now) => {
      if (!this.renderer || !this.controls) return;
      const live = getLive();
      if (live && !isPreviewOn()) return;
      if (now - this.lastRenderEnd < this.renderCost * 2) return;
      const t0 = performance.now();
      const q = live?.body.data.qpos;
      const target = q
        ? new THREE.Vector3(q[1], Math.max(q[2], 0.2), q[0])
        : this.controls.target.clone();
      if (live) live.body.redraw();
      if (this.tween) {
        const k = Math.min(1, (now - this.tween.t0) / 480);
        const e = 1 - Math.pow(1 - k, 3);
        const { from, to } = this.tween;
        let dTheta = to.theta - from.theta;
        dTheta = Math.atan2(Math.sin(dTheta), Math.cos(dTheta));
        const off = new THREE.Vector3().setFromSpherical(
          new THREE.Spherical(
            from.radius + (to.radius - from.radius) * e,
            from.phi + (to.phi - from.phi) * e,
            from.theta + dTheta * e,
          ),
        );
        this.camera.position.copy(target).add(off);
        if (k >= 1) this.tween = null;
      } else if (live) {
        this.camera.position.add(target.clone().sub(this.controls.target));
      }
      this.controls.target.copy(target);
      this.sun.target.position.copy(target);
      this.sun.position.copy(target).add(new THREE.Vector3(2.4, 5, 3));
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      this.lastRenderEnd = performance.now();
      this.renderCost = this.lastRenderEnd - t0;
    });
  }

  get hasWebGl() {
    return this.renderer !== null;
  }

  fit() {
    const w = this.stageEl.clientWidth;
    const h = this.stageEl.clientHeight;
    if (!this.renderer || !w || !h) return;
    this.camera.aspect = w / h;
    this.camera.setViewOffset(w, h, -w * 0.07, 0, w, h);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  setView(name: ViewName) {
    document
      .querySelectorAll("#viewGrp button")
      .forEach((b) =>
        b.setAttribute("aria-pressed", String((b as HTMLElement).dataset.v === name)),
      );
    if (!this.controls) return;
    const to = new THREE.Spherical().setFromVector3(VIEWS[name]);
    if (this.reduceMotion) {
      this.tween = null;
      this.camera.position
        .copy(this.controls.target)
        .add(new THREE.Vector3().setFromSpherical(to));
      return;
    }
    const offset = this.camera.position.clone().sub(this.controls.target);
    this.tween = {
      from: new THREE.Spherical().setFromVector3(offset),
      to,
      t0: performance.now(),
    };
  }

  zoom(d: number) {
    this.renderer?.domElement.dispatchEvent(
      new WheelEvent("wheel", { deltaY: d * 240, bubbles: true, cancelable: true }),
    );
  }

  attachBody(body: PhysicsBody, challenge: Challenge, goalX: number | null, spawnLift: number) {
    if (!this.renderer) return;
    body.root.children
      .filter((o) => o instanceof THREE.AxesHelper)
      .forEach((o) => o.removeFromParent());
    addCourseMarkers(body.root, challenge, goalX, spawnLift);
    body.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.receiveShadow = true;
      m.castShadow = !(m.geometry instanceof THREE.PlaneGeometry);
    });
    body.redraw();
    this.scene.add(body.root);
    this.idleGrid.visible = false;
  }

  showIdleGrid() {
    this.idleGrid.visible = true;
  }

  dispose() {
    this.renderer?.setAnimationLoop(null);
    this.ro.disconnect();
    this.controls?.dispose();
    this.renderer?.dispose();
    this.renderer?.domElement.remove();
  }
}
