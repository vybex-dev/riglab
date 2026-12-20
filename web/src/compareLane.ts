// Per-lane MuJoCo world, policy runner, 3D scene/camera, and outcome scoring for Compare mode.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import * as ort from "onnxruntime-web/wasm";
import { PhysicsBody } from "./physicsBody.ts";
import { PolicyRunner, type PolicySpec } from "./policyRunner.ts";
import type { Challenge } from "./challenge.ts";
import { buildWorld } from "./terrain.ts";
import { FallDetector, type Verdict } from "./fallDetector.ts";
import { REASON_TEXT } from "./crashLog.ts";
import {
  FOG_COLOR,
  VIEWS,
  addCourseMarkers,
  createScanOverlay,
  type ViewName,
} from "./compareStage.ts";

export const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
export const cap1 = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const SLOT = ["A", "B"] as const;

export type Kind = "finished" | "survived" | "fell";
export type Res = { kind: Kind; time: number; dist: number; reason?: string };
export type Outcome = {
  tone: "idle" | "live" | "win" | "loss" | "level";
  head: string;
  sub: string;
  lead: 0 | 1 | null;
  final: boolean;
};

export type LaneContext = {
  baseXml: string;
  spec: PolicySpec;
  sky: THREE.Texture;
  reduceMotion: boolean;
  isRunning: () => boolean;
  getSimTime: () => number;
  getShoveN: () => number;
  getShowScan: () => boolean;
  getPushBanner: () => { text: string; until: number };
  onLeaderChange: (idx: number) => void;
};

export class Lane {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(38, 1, 0.05, 100);
  readonly renderer = new THREE.WebGLRenderer({ antialias: true });
  readonly controls: OrbitControls;
  readonly sun = new THREE.DirectionalLight(0xffffff, 2.1);
  session?: ort.InferenceSession;
  body?: PhysicsBody;
  runner?: PolicyRunner;
  detector?: FallDetector;
  readonly view: HTMLElement;
  readonly key: string;
  readonly idx: number;
  readonly hud: HTMLElement;
  torso = 0;
  goalX: number | null = null;
  verdict: Verdict | null = null;
  finishedAt: number | null = null;
  shoveLeft = 0;
  lastShove = -9;
  scanOverlay?: ReturnType<typeof createScanOverlay>;
  tween: { from: THREE.Spherical; to: THREE.Spherical; t0: number } | null =
    null;
  private readonly el = new Map<string, HTMLElement>();
  private readonly ctx: LaneContext;
  private readonly ro: ResizeObserver;

  constructor(view: HTMLElement, key: string, idx: number, ctx: LaneContext) {
    this.view = view;
    this.key = key;
    this.idx = idx;
    this.ctx = ctx;
    this.hud = $(`hud${key.toUpperCase()}`);
    this.scene.background = ctx.sky;
    this.scene.fog = new THREE.Fog(FOG_COLOR, 9, 34);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a949e, 1.5));
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const sc = this.sun.shadow.camera;
    sc.left = -3.2;
    sc.right = 3.2;
    sc.top = 3.2;
    sc.bottom = -3.2;
    sc.near = 0.5;
    sc.far = 16;
    this.sun.shadow.intensity = 0.55;
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.02;
    this.scene.add(this.sun, this.sun.target);
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    view.prepend(this.renderer.domElement);
    this.camera.position.copy(new THREE.Vector3(0, 0.4, 0).add(VIEWS.angle));
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enablePan = false;
    this.controls.minDistance = 1.3;
    this.controls.maxDistance = 9;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.03;
    this.controls.target.set(0, 0.4, 0);
    this.controls.addEventListener("start", () => {
      this.tween = null; // the person takes over the camera
      this.ctx.onLeaderChange(this.idx); // and this lane leads when the cameras are linked
    });
    this.ro = new ResizeObserver(() => this.fit());
    this.ro.observe(view);
    this.fit();
    for (const id of [
      "state",
      "why",
      "time",
      "dist",
      "speed",
      "up",
      "h",
      "prog",
      "push",
    ])
      this.el.set(id, $(`${key}-${id}`));
  }

  fit() {
    const w = this.view.clientWidth,
      h = this.view.clientHeight;
    if (!w || !h) return;
    this.camera.aspect = w / h;
    // Slide the picture to the right so the robot sits clear of the readout card.
    this.camera.setViewOffset(w, h, -w * 0.07, 0, w, h);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  infer = async (obs: Float32Array) => {
    const s = this.session!;
    const out = await s.run({
      [s.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]),
    });
    return out[s.outputNames[0]].data as Float32Array;
  };

  get done() {
    return !!this.verdict || this.finishedAt !== null;
  }

  async build(c: Challenge, spd: number) {
    const world = buildWorld(this.ctx.baseXml, c);
    const next = await PhysicsBody.fromXml(world.xml, world.finish);
    this.body?.dispose();
    this.body = next;
    // Tidy the scene: no debug axes, shadows on, a start line and a finish gantry.
    next.root.children
      .filter((o) => o instanceof THREE.AxesHelper)
      .forEach((o) => o.removeFromParent());
    addCourseMarkers(next.root, c, world.goalX, world.spawnLift);
    next.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.receiveShadow = true;
      m.castShadow = !(m.geometry instanceof THREE.PlaneGeometry);
    });
    this.scanOverlay = createScanOverlay(next.root);
    this.scene.add(next.root);
    this.runner = new PolicyRunner(
      next.mujoco,
      next.model,
      next.data,
      this.ctx.spec,
      this.infer,
    );
    this.runner.lift = world.spawnLift;
    this.goalX = world.goalX;
    this.detector = new FallDetector(next.mujoco, next.model, next.data);
    this.torso = next.bodyId("torso");
    this.reset(spd);
  }

  syncScan() {
    if (this.scanOverlay && this.runner)
      this.scanOverlay.sync(
        this.runner.scanStarts,
        this.runner.scanHits,
        this.ctx.getShowScan(),
      );
  }

  reset(spd: number) {
    if (!this.body || !this.runner) return;
    this.verdict = null;
    this.finishedAt = null;
    this.shoveLeft = 0;
    this.lastShove = -9;
    this.detector!.reset();
    this.body.data.xfrc_applied.fill(0);
    this.runner.reset();
    this.runner.command[0] = spd;
    this.body.redraw();
    this.syncScan();
  }

  /** One 20 ms decision. Returns the status after it, or null if this robot is already done. */
  async decide(spd: number) {
    if (!this.runner || !this.body || this.done) return null;
    this.body.data.xfrc_applied[6 * this.torso] =
      this.shoveLeft > 0 ? this.ctx.getShoveN() : 0;
    if (this.shoveLeft > 0) this.shoveLeft--;
    await this.runner.decide();
    this.syncScan();
    const s = this.runner.status();
    this.verdict = this.detector!.check(
      this.runner.time,
      s.upright,
      s.height,
      spd,
    );
    if (this.goalX !== null && this.body.data.qpos[0] >= this.goalX)
      this.finishedAt = this.runner.time;
    if (this.done) this.body.data.xfrc_applied.fill(0);
    return s;
  }

  get x() {
    return this.body?.data.qpos[0] ?? 0;
  }

  get tone(): "idle" | "run" | "fell" | "done" {
    return this.verdict
      ? "fell"
      : this.finishedAt !== null
        ? "done"
        : this.ctx.isRunning() && this.ctx.getSimTime() > 0
          ? "run"
          : "idle";
  }

  offset() {
    return this.camera.position.clone().sub(this.controls.target);
  }

  setView(name: ViewName) {
    const to = new THREE.Spherical().setFromVector3(VIEWS[name]);
    if (this.ctx.reduceMotion) {
      this.tween = null;
      this.camera.position
        .copy(this.controls.target)
        .add(new THREE.Vector3().setFromSpherical(to));
      return;
    }
    this.tween = {
      from: new THREE.Spherical().setFromVector3(this.offset()),
      to,
      t0: performance.now(),
    };
  }

  private text(id: string, v: string) {
    const e = this.el.get(id)!;
    if (e.textContent !== v) e.textContent = v;
  }

  /** Draw one frame. A linked follower passes the leader's camera offset. Returns this lane's offset. */
  frame(now: number, shared: THREE.Vector3 | null): THREE.Vector3 | null {
    if (!this.body || !this.runner) return null;
    const s = this.runner.status(),
      q = this.body.data.qpos;
    const simTime = this.ctx.getSimTime();

    const tone = this.tone;
    if (this.hud.dataset.tone !== tone) this.hud.dataset.tone = tone;
    let label = "Ready";
    if (this.verdict) label = `Fell at ${this.verdict.time.toFixed(1)} s`;
    else if (this.finishedAt !== null)
      label = `Finished in ${this.finishedAt.toFixed(1)} s`;
    else if (tone === "run") label = "Walking";
    else if (simTime > 0) label = "Paused";
    this.text("state", label);
    const why = this.el.get("why")!;
    why.hidden = !this.verdict;
    if (this.verdict) {
      this.text("why", cap1(REASON_TEXT[this.verdict.reason]));
      why.title = this.verdict.detail;
    }
    this.text("time", this.runner.time.toFixed(1));
    this.text("dist", Math.max(0, q[0]).toFixed(2));
    this.text("speed", Math.max(0, this.body.data.qvel[0]).toFixed(2));
    this.text("up", s.upright.toFixed(2));
    this.text("h", Math.max(0, s.height).toFixed(2));
    this.el.get("prog")!.style.width = this.goalX
      ? `${Math.max(0, Math.min(1, q[0] / this.goalX)) * 100}%`
      : "0%";
    const pushEl = this.el.get("push")!;
    const banner = this.ctx.getPushBanner();
    const showPush =
      (!this.done && simTime - this.lastShove < 0.5) ||
      performance.now() < banner.until;
    if (showPush)
      pushEl.textContent =
        performance.now() < banner.until ? banner.text : "Shoved";
    pushEl.classList.toggle("on", showPush);

    const target = new THREE.Vector3(q[1], Math.max(q[2], 0.2), q[0]);
    let off: THREE.Vector3;
    if (shared) off = shared;
    else if (this.tween) {
      const k = Math.min(1, (now - this.tween.t0) / 480),
        e = 1 - Math.pow(1 - k, 3),
        { from, to } = this.tween;
      let dTheta = to.theta - from.theta;
      dTheta = Math.atan2(Math.sin(dTheta), Math.cos(dTheta));
      off = new THREE.Vector3().setFromSpherical(
        new THREE.Spherical(
          from.radius + (to.radius - from.radius) * e,
          from.phi + (to.phi - from.phi) * e,
          from.theta + dTheta * e,
        ),
      );
      if (k >= 1) this.tween = null;
    } else off = this.offset();
    this.controls.target.copy(target);
    this.camera.position.copy(target).add(off);
    this.controls.update();
    this.sun.target.position.copy(target);
    this.sun.position.copy(target).add(new THREE.Vector3(2.4, 5, 3));
    this.renderer.render(this.scene, this.camera);
    return this.offset();
  }

  dispose() {
    this.ro.disconnect();
    this.body?.dispose();
    this.body = undefined;
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}

export const resOf = (l: Lane): Res => ({
  kind: l.verdict ? "fell" : l.finishedAt !== null ? "finished" : "survived",
  time: l.verdict ? l.verdict.time : (l.finishedAt ?? l.runner?.time ?? 0),
  dist: Math.max(0, l.x),
  reason: l.verdict ? REASON_TEXT[l.verdict.reason] : undefined,
});

/** 0 = A is better, 1 = B is better, null = level. Finished beats still standing beats fell. */
export function better(a: Res, b: Res): 0 | 1 | null {
  const rank = { finished: 2, survived: 1, fell: 0 } as const;
  if (a.kind !== b.kind) return rank[a.kind] > rank[b.kind] ? 0 : 1;
  if (a.kind === "finished")
    return Math.abs(a.time - b.time) < 0.05 ? null : a.time < b.time ? 0 : 1;
  if (Math.abs(a.dist - b.dist) > 0.05) return a.dist > b.dist ? 0 : 1;
  if (a.kind === "fell" && Math.abs(a.time - b.time) > 0.2)
    return a.time > b.time ? 0 : 1;
  return null;
}

export function computeOutcome(
  lanes: Lane[],
  simTime: number,
  running: boolean,
  shortName: (i: number) => string,
): Outcome {
  const [a, b] = lanes;
  if (!simTime)
    return {
      tone: "idle",
      head: "Same ground, same shoves",
      sub: "Press Run both to start the test. Both robots get every command at the same moment.",
      lead: null,
      final: false,
    };
  const ra = resOf(a),
    rb = resOf(b),
    w = better(ra, rb),
    gap = Math.abs(ra.dist - rb.dist);
  const final = a.done && b.done;
  const N = (i: number) => `${SLOT[i]} (${shortName(i)})`;
  if (!final) {
    const parts = [a, b].flatMap((l, i) =>
      l.verdict
        ? [`${N(i)} fell at ${l.verdict.time.toFixed(1)} s`]
        : l.finishedAt !== null
          ? [`${N(i)} finished in ${l.finishedAt.toFixed(1)} s`]
          : [],
    );
    const head =
      w === null
        ? "Level so far"
        : `${SLOT[w]} leads${ra.kind === rb.kind && gap > 0.05 ? ` by ${gap.toFixed(2)} m` : ""}`;
    return {
      tone: "live",
      head,
      sub: parts.join(". ") || (running ? "Both still walking." : "Paused."),
      lead: w,
      final: false,
    };
  }
  if (ra.kind === "finished" && rb.kind === "finished")
    return w === null
      ? {
          tone: "level",
          head: "Dead heat",
          sub: `Both finished in about ${ra.time.toFixed(1)} s.`,
          lead: null,
          final: true,
        }
      : {
          tone: "win",
          head: `${SLOT[w]} wins by ${Math.abs(ra.time - rb.time).toFixed(1)} s`,
          sub: `${N(0)} ${ra.time.toFixed(1)} s, ${N(1)} ${rb.time.toFixed(1)} s.`,
          lead: w,
          final: true,
        };
  if (ra.kind === "fell" && rb.kind === "fell")
    return {
      tone: w === null ? "level" : "loss",
      head:
        w === null ? "Both fell together" : `Both fell. ${SLOT[w]} got further`,
      sub: `${N(0)} fell at ${ra.time.toFixed(1)} s (${ra.dist.toFixed(2)} m). ${N(1)} fell at ${rb.time.toFixed(1)} s (${rb.dist.toFixed(2)} m).`,
      lead: w,
      final: true,
    };
  if (ra.kind === "survived" && rb.kind === "survived")
    return {
      tone: w === null ? "level" : "win",
      head: w === null ? "Both stayed up" : `${SLOT[w]} got further`,
      sub: `${N(0)} ${ra.dist.toFixed(2)} m, ${N(1)} ${rb.dist.toFixed(2)} m.`,
      lead: w,
      final: true,
    };
  const f = ra.kind === "fell" ? 0 : 1;
  const [rw, rl] = f === 0 ? [rb, ra] : [ra, rb];
  return {
    tone: "win",
    head: `${SLOT[1 - f]} wins`,
    sub: `${N(1 - f)} ${rw.kind === "finished" ? `finished in ${rw.time.toFixed(1)} s` : "stayed on its feet"}. ${N(f)} fell at ${rl.time.toFixed(1)} s: ${rl.reason}.`,
    lead: (1 - f) as 0 | 1,
    final: true,
  };
}
