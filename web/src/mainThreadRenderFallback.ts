// Dynamically imported fallback renderer used ONLY if OffscreenCanvas WebGL is unavailable.
// Physics stepping and ONNX inference still stay inside the Web Worker.
import * as THREE from "three";
import type { Challenge } from "./challenge.ts";
import { DEFAULT_CHALLENGE } from "./challenge.ts";
import type { Course } from "./course.ts";
import { buildCourseWorld } from "./courseWorld.ts";
import { addCourseMarkers, createScanOverlay, FOG_COLOR, skyTexture } from "./compareStage.ts";
import { sphericalToCartesian, type SphericalPose } from "./orbitCamera.ts";
import { PhysicsBody, stageTheme } from "./physicsBody.ts";
import { buildWorld } from "./terrain.ts";

export class MainThreadRenderFallback {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(38, 1, 0.05, 100);
  private readonly sun = new THREE.DirectionalLight(0xffffff, 2.1);
  private body: PhysicsBody | null = null;
  private scanOverlay: ReturnType<typeof createScanOverlay> | null = null;
  private showScan = true;
  private cameraPose: SphericalPose = { radius: 5.47, phi: 1.14, theta: -2.14 };

  constructor(canvas: HTMLCanvasElement, width: number, height: number, dpr: number) {
    stageTheme.floor = 0xd5dbe1;
    stageTheme.gridMajor = 0xb4bdc6;
    stageTheme.gridMinor = 0xc9d0d7;

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(dpr, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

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

    this.resize(width, height, dpr);
  }

  resize(width: number, height: number, dpr: number) {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    this.camera.aspect = w / h;
    this.camera.setViewOffset(w, h, -w * 0.07, 0, w, h);
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(Math.min(dpr, 2));
    this.renderer.setSize(w, h, false);
  }

  setCamera(pose: SphericalPose) {
    this.cameraPose = pose;
    this.render();
  }

  setShowScan(show: boolean) {
    this.showScan = show;
  }

  async loadChallenge(baseXml: string, challenge: Challenge) {
    const world = buildWorld(baseXml, challenge);
    const next = await PhysicsBody.fromXml(world.xml, world.finish);
    this.attach(next, challenge, world.goalX, world.spawnLift, 0);
  }

  async loadCourse(baseXml: string, course: Course) {
    const cw = buildCourseWorld(baseXml, course);
    const next = await PhysicsBody.fromXml(cw.xml, cw.finish);
    const challenge: Challenge = {
      ...DEFAULT_CHALLENGE,
      ground: "flat",
      speed_mps: course.speed_mps,
      grip: course.grip,
      seed: course.seed,
      note: course.name,
    };
    const finishZ = cw.pieces[cw.pieces.length - 1]?.z1 ?? 0;
    this.attach(next, challenge, cw.goalX, cw.spawnLift, finishZ);
  }

  private attach(
    next: PhysicsBody,
    challenge: Challenge,
    goalX: number | null,
    spawnLift: number,
    finishZ: number,
  ) {
    this.body?.dispose();
    this.body = next;
    next.root.children.filter((o) => o instanceof THREE.AxesHelper).forEach((o) => o.removeFromParent());
    const before = next.root.children.length;
    addCourseMarkers(next.root, challenge, goalX, spawnLift);
    if (finishZ !== 0) {
      for (let i = before + 1; i < next.root.children.length; i++) {
        next.root.children[i].position.z += finishZ;
      }
    }
    next.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.receiveShadow = true;
      m.castShadow = !(m.geometry instanceof THREE.PlaneGeometry);
    });
    this.scanOverlay = createScanOverlay(next.root);
    this.scene.add(next.root);
    this.render();
  }

  updatePose(qpos: ArrayLike<number>, scanStarts?: Float32Array, scanHits?: Float32Array) {
    if (!this.body) return;
    this.body.data.qpos.set(qpos);
    this.body.mujoco.mj_kinematics(this.body.model, this.body.data);
    this.body.redraw();
    if (this.scanOverlay && scanStarts && scanHits) {
      this.scanOverlay.sync(scanStarts, scanHits, this.showScan);
    }
    this.render();
  }

  render() {
    const q = this.body?.data.qpos;
    const target = q
      ? new THREE.Vector3(q[1], Math.max(q[2], 0.2), q[0])
      : new THREE.Vector3(0, 0.4, 0);
    const [ox, oy, oz] = sphericalToCartesian(this.cameraPose);
    this.camera.position.set(target.x + ox, target.y + oy, target.z + oz);
    this.camera.lookAt(target);
    this.sun.target.position.copy(target);
    this.sun.position.copy(target).add(new THREE.Vector3(2.4, 5, 3));
    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.body?.dispose();
    this.body = null;
    this.renderer.dispose();
  }
}
