// Three.js scene, camera presets, zoom controls, and mesh preparation for the Simulator page.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { stageTheme, type PhysicsBody } from "./physicsBody.ts";
import type { Challenge } from "./challenge.ts";
import { FOG_COLOR, VIEWS, addCourseMarkers, skyTexture, type ViewName } from "./compareStage.ts";

export class ChallengeStage {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(38, 1, 0.05, 100);
  readonly renderer = new THREE.WebGLRenderer({ antialias: true });
  readonly controls: OrbitControls;
  readonly sun = new THREE.DirectionalLight(0xffffff, 2.1);
  private readonly stageEl: HTMLElement;
  private readonly reduceMotion: boolean;
  private readonly ro: ResizeObserver;
  private tween: { from: THREE.Spherical; to: THREE.Spherical; t0: number } | null = null;

  constructor(stageEl: HTMLElement, reduceMotion: boolean) {
    this.stageEl = stageEl;
    this.reduceMotion = reduceMotion;
    stageTheme.floor = 0xd5dbe1;
    stageTheme.gridMajor = 0xb4bdc6;
    stageTheme.gridMinor = 0xc9d0d7;

    this.scene.background = skyTexture();
    this.scene.fog = new THREE.Fog(FOG_COLOR, 9, 34);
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
    this.scene.add(this.sun, this.sun.target);

    this.camera.position.copy(new THREE.Vector3(0, 0.4, 0).add(VIEWS.angle));
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    stageEl.prepend(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enablePan = false;
    this.controls.minDistance = 1.3;
    this.controls.maxDistance = 9;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.03;
    this.controls.target.set(0, 0.4, 0);
    this.controls.addEventListener("start", () => {
      this.tween = null;
    });

    this.ro = new ResizeObserver(() => this.fit());
    this.ro.observe(stageEl);
    this.fit();
  }

  dispose() {
    this.renderer.setAnimationLoop(null);
    this.ro.disconnect();
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  fit() {
    const w = this.stageEl.clientWidth;
    const h = this.stageEl.clientHeight;
    if (!w || !h) return;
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
    this.renderer.domElement.dispatchEvent(
      new WheelEvent("wheel", { deltaY: d * 240, bubbles: true, cancelable: true }),
    );
  }

  decorateBody(
    next: PhysicsBody,
    challenge: Challenge,
    goalX: number | null,
    spawnLift: number,
    finishElevationZ = 0,
  ) {
    next.root.children
      .filter((o) => o instanceof THREE.AxesHelper)
      .forEach((o) => o.removeFromParent());
    const before = next.root.children.length;
    addCourseMarkers(next.root, challenge, goalX, spawnLift);
    if (finishElevationZ !== 0) {
      for (let i = before + 1; i < next.root.children.length; i++) {
        next.root.children[i].position.z += finishElevationZ;
      }
    }
    next.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.receiveShadow = true;
      m.castShadow = !(m.geometry instanceof THREE.PlaneGeometry);
    });
    this.scene.add(next.root);
  }

  renderFrame(now: number, q: ArrayLike<number>) {
    const target = new THREE.Vector3(q[1], Math.max(q[2], 0.2), q[0]);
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
    } else {
      this.camera.position.add(target.clone().sub(this.controls.target));
    }
    this.controls.target.copy(target);
    this.controls.update();
    this.sun.target.position.copy(target);
    this.sun.position.copy(target).add(new THREE.Vector3(2.4, 5, 3));
    this.renderer.render(this.scene, this.camera);
  }
}
