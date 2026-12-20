// Main-thread client for simWorker.ts: manages the OffscreenCanvas (with main-thread fallback),
// SharedArrayBuffer/fallback observation ring buffer, OrbitCameraController, and typed RPCs.
import mujocoWasmUrl from "@mujoco/mujoco/mujoco.wasm?url";
import { reportPartProgress } from "./boot.ts";
import type { Challenge } from "./challenge.ts";
import type { Course } from "./course.ts";
import type { Frame } from "./crashLog.ts";
import type { Verdict } from "./fallDetector.ts";
import {
  OrbitCameraController,
  type CameraViewName,
  type SphericalPose,
} from "./orbitCamera.ts";
import type { OrtBackend } from "./ortEp.ts";
import type { PolicySpec } from "./policyRunner.ts";
import {
  allocateRingBuffer,
  ObservationRingReader,
  RING_CAPACITY,
  type DecodedRingFrame,
} from "./ringBuffer.ts";
import type { SensorPreset } from "./sensorModel.ts";
import type { Check, ErrorLog, ModelInfo } from "./agentReport.ts";
import type { TestCase } from "./agentPlan.ts";
import type {
  AgentSimulated,
  InitReplyData,
  LoadPolicyReplyData,
  LoadWorldReplyData,
  ScriptPayload,
  WorkerEvent,
  WorkerMode,
  WorkerRequest,
} from "./simProtocol.ts";
import type { MainThreadRenderFallback } from "./mainThreadRenderFallback.ts";

type WorkerRpcRequest = WorkerRequest extends infer R
  ? R extends { id: number }
    ? Omit<R, "id">
    : never
  : never;

export type SimClientHandlers = {
  onEpSelected?: (info: {
    backend: OrtBackend;
    label: string;
    detail: string;
    ortVersion: string;
    shared: boolean;
    offscreen: boolean;
  }) => void;
  onVerdict?: (ev: Extract<WorkerEvent, { type: "verdict" }>) => void;
  onFinished?: (ev: Extract<WorkerEvent, { type: "finished" }>) => void;
  onTimedOut?: (ev: Extract<WorkerEvent, { type: "timedOut" }>) => void;
  onScriptMatched?: (matched: boolean) => void;
  onScriptSpeed?: (speed_mps: number) => void;
  onStopped?: () => void;
  onAgentProgress?: (timeLabel: string, status?: string) => void;
  onAgentCheck?: (ev: Extract<WorkerEvent, { type: "agentCheck" }>) => void;
  onCameraInteract?: () => void;
  onCameraChange?: (pose: SphericalPose) => void;
  onError?: (message: string) => void;
};

export type SimClientOptions = {
  stageEl: HTMLElement;
  baseXml: string;
  spec: PolicySpec;
  mode: WorkerMode;
  reduceMotion: boolean;
  handlers?: SimClientHandlers;
};

export class SimClient {
  readonly canvas: HTMLCanvasElement;
  readonly ring: ObservationRingReader;
  readonly shared: boolean;
  hasWebGl = false;
  offscreen = false;
  backend: OrtBackend | null = null;

  private readonly stageEl: HTMLElement;
  private readonly baseXml: string;
  private readonly worker: Worker;
  private readonly camera: OrbitCameraController;
  private readonly ro: ResizeObserver;
  private readonly handlers: SimClientHandlers;
  private fallbackRenderer: MainThreadRenderFallback | null = null;
  private pending = new Map<
    number,
    { resolve: (data: unknown) => void; reject: (err: Error) => void }
  >();
  private nextId = 1;
  private disposed = false;

  private constructor(
    opts: SimClientOptions,
    canvas: HTMLCanvasElement,
    ring: ObservationRingReader,
    shared: boolean,
    worker: Worker,
    camera: OrbitCameraController,
    ro: ResizeObserver,
  ) {
    this.stageEl = opts.stageEl;
    this.baseXml = opts.baseXml;
    this.handlers = opts.handlers ?? {};
    this.canvas = canvas;
    this.ring = ring;
    this.shared = shared;
    this.worker = worker;
    this.camera = camera;
    this.ro = ro;
  }

  static async create(opts: SimClientOptions): Promise<SimClient> {
    const canvas = document.createElement("canvas");
    opts.stageEl.prepend(canvas);

    const { buffer, shared } = allocateRingBuffer(RING_CAPACITY);
    const ring = new ObservationRingReader(buffer, shared);
    const worker = new Worker(new URL("./simWorker.ts", import.meta.url), { type: "module" });

    let client!: SimClient;

    const camera = new OrbitCameraController({
      canvas,
      reduceMotion: opts.reduceMotion,
      initialView: "angle",
      onInteract: () => opts.handlers?.onCameraInteract?.(),
      onChange: (pose) => {
        client?.sendCamera(pose);
        opts.handlers?.onCameraChange?.(pose);
      },
    });

    const ro = new ResizeObserver(() => client?.syncSize());
    ro.observe(opts.stageEl);

    client = new SimClient(opts, canvas, ring, shared, worker, camera, ro);

    worker.addEventListener("message", (ev: MessageEvent<WorkerEvent>) => {
      client.handleEvent(ev.data);
    });
    worker.addEventListener("error", (ev) => {
      const msg = ev.message || "Worker error";
      client.handlers.onError?.(msg);
      for (const [, p] of client.pending) p.reject(new Error(msg));
      client.pending.clear();
    });

    const w = Math.max(1, opts.stageEl.clientWidth);
    const h = Math.max(1, opts.stageEl.clientHeight);
    const dpr = Math.min(typeof devicePixelRatio === "number" ? devicePixelRatio : 1, 2);

    let offscreenCanvas: OffscreenCanvas | undefined;
    const canOffscreen =
      typeof HTMLCanvasElement !== "undefined" &&
      "transferControlToOffscreen" in HTMLCanvasElement.prototype;
    if (canOffscreen) {
      try {
        offscreenCanvas = canvas.transferControlToOffscreen();
      } catch {
        offscreenCanvas = undefined;
      }
    }

    const baseUrl = new URL(import.meta.env.BASE_URL, location.href).href;
    const resolvedMujocoUrl = new URL(mujocoWasmUrl, location.href).href;
    const transfer: Transferable[] = [];
    if (offscreenCanvas) transfer.push(offscreenCanvas);

    const initReply = await client.call<InitReplyData>(
      {
        type: "init",
        baseUrl,
        mujocoWasmUrl: resolvedMujocoUrl,
        baseXml: opts.baseXml,
        spec: opts.spec,
        mode: opts.mode,
        canvas: offscreenCanvas,
        sharedRing: shared ? buffer : undefined,
        shared,
        width: w,
        height: h,
        dpr,
        reduceMotion: opts.reduceMotion,
      },
      transfer,
    );

    client.hasWebGl = initReply.hasWebGl;
    client.offscreen = initReply.offscreen;

    // Fallback: if worker could not use OffscreenCanvas WebGL (and no canvas was transferred),
    // dynamically import the main-thread Three.js renderer while physics + ONNX stay in the worker.
    if (!initReply.hasWebGl && !offscreenCanvas && opts.mode !== "agent") {
      try {
        const probe = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
        if (probe) {
          const { MainThreadRenderFallback } = await import("./mainThreadRenderFallback.ts");
          client.fallbackRenderer = new MainThreadRenderFallback(canvas, w, h, dpr);
          client.fallbackRenderer.setCamera(camera.getPose());
          client.hasWebGl = true;
        }
      } catch {
        client.fallbackRenderer = null;
      }
    }

    // Ensure worker camera matches initial OrbitCamera pose
    client.sendCamera(camera.getPose());
    return client;
  }

  private handleEvent(ev: WorkerEvent) {
    if (this.disposed) return;
    switch (ev.type) {
      case "reply": {
        const p = this.pending.get(ev.id);
        if (!p) return;
        this.pending.delete(ev.id);
        if (ev.ok) p.resolve(ev.data);
        else {
          const err = new Error(ev.error) as Error & { stage?: string };
          if (ev.stage) err.stage = ev.stage;
          p.reject(err);
        }
        return;
      }
      case "bootPart": {
        reportPartProgress(ev.part, ev.loaded, ev.total, ev.state === "ok");
        return;
      }
      case "epSelected": {
        this.backend = ev.backend;
        this.handlers.onEpSelected?.({
          backend: ev.backend,
          label: ev.label,
          detail: ev.detail,
          ortVersion: ev.ortVersion,
          shared: this.shared,
          offscreen: this.offscreen,
        });
        return;
      }
      case "ringSlot": {
        this.ring.pushFallback(ev.slot);
        return;
      }
      case "renderPose": {
        this.fallbackRenderer?.updatePose(ev.qpos, ev.scanStarts, ev.scanHits);
        return;
      }
      case "verdict": {
        this.handlers.onVerdict?.(ev);
        return;
      }
      case "finished": {
        this.handlers.onFinished?.(ev);
        return;
      }
      case "timedOut": {
        this.handlers.onTimedOut?.(ev);
        return;
      }
      case "scriptMatched": {
        this.handlers.onScriptMatched?.(ev.matched);
        return;
      }
      case "scriptSpeed": {
        this.handlers.onScriptSpeed?.(ev.speed_mps);
        return;
      }
      case "stopped": {
        this.handlers.onStopped?.();
        return;
      }
      case "agentProgress": {
        this.handlers.onAgentProgress?.(ev.timeLabel, ev.status);
        return;
      }
      case "agentCheck": {
        this.handlers.onAgentCheck?.(ev);
        return;
      }
      case "error": {
        this.handlers.onError?.(ev.message);
        return;
      }
    }
  }

  private call<T>(req: WorkerRpcRequest, transfer?: Transferable[]): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("SimClient disposed"));
    const id = this.nextId++;
    const full = { ...req, id } as WorkerRequest;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (d) => resolve(d as T),
        reject,
      });
      if (transfer && transfer.length) this.worker.postMessage(full, transfer);
      else this.worker.postMessage(full);
    });
  }

  private post(req: WorkerRequest) {
    if (this.disposed) return;
    this.worker.postMessage(req);
  }

  private sendCamera(pose: SphericalPose) {
    this.post({ type: "setCamera", pose });
    this.fallbackRenderer?.setCamera(pose);
  }

  syncSize() {
    const w = this.stageEl.clientWidth;
    const h = this.stageEl.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(typeof devicePixelRatio === "number" ? devicePixelRatio : 1, 2);
    this.post({ type: "resize", width: w, height: h, dpr });
    this.fallbackRenderer?.resize(w, h, dpr);
  }

  async loadPolicy(bytes: Uint8Array, name: string, validate = false): Promise<LoadPolicyReplyData> {
    const copy = bytes.slice();
    return this.call<LoadPolicyReplyData>(
      { type: "loadPolicy", bytes: copy.buffer, name, validate },
      [copy.buffer],
    );
  }

  async loadChallenge(
    challenge: Challenge,
    opts?: {
      massScale?: number;
      motorScale?: number;
      turnRate?: number;
      sensorDelaySteps?: number;
      sensorPreset?: SensorPreset;
      showScan?: boolean;
    },
  ): Promise<LoadWorldReplyData> {
    this.ring.clear();
    const res = await this.call<LoadWorldReplyData>({
      type: "loadWorld",
      kind: "challenge",
      challenge,
      ...opts,
    });
    if (this.fallbackRenderer) await this.fallbackRenderer.loadChallenge(this.baseXml, challenge);
    return res;
  }

  async loadCourse(
    course: Course,
    opts?: {
      massScale?: number;
      motorScale?: number;
      turnRate?: number;
      sensorDelaySteps?: number;
      sensorPreset?: SensorPreset;
      showScan?: boolean;
    },
  ): Promise<LoadWorldReplyData> {
    this.ring.clear();
    const res = await this.call<LoadWorldReplyData>({
      type: "loadWorld",
      kind: "course",
      course,
      ...opts,
    });
    if (this.fallbackRenderer) await this.fallbackRenderer.loadCourse(this.baseXml, course);
    return res;
  }

  setRunning(running: boolean) {
    this.post({ type: "setRunning", running });
  }

  reset(speed?: number) {
    this.ring.clear();
    this.post({ type: "reset", speed });
  }

  setRate(rate: number) {
    this.post({ type: "setRate", rate });
  }

  setCommand(cmd: { speed?: number; turnRate?: number }) {
    this.post({ type: "setCommand", ...cmd });
  }

  setSimParams(massScale: number, motorScale: number) {
    this.post({ type: "setSimParams", massScale, motorScale });
  }

  setSensorDelay(steps: number) {
    this.post({ type: "setSensorDelay", steps });
  }

  setSensorPreset(preset: SensorPreset) {
    this.post({ type: "setSensorPreset", preset });
  }

  setShowScan(show: boolean) {
    this.post({ type: "setShowScan", show });
    this.fallbackRenderer?.setShowScan(show);
  }

  setStopOnFail(stopOnFail: boolean) {
    this.post({ type: "setStopOnFail", stopOnFail });
  }

  setMaxSim(maxSim: number | null) {
    this.post({ type: "setMaxSim", maxSim });
  }

  setAutoShove(everyS: number, forceN: number) {
    this.post({ type: "setAutoShove", everyS, forceN });
  }

  shove(forceN: number, decisions = 5) {
    this.post({ type: "shove", forceN, decisions });
  }

  setScript(script: ScriptPayload | null) {
    this.post({ type: "setScript", script });
  }

  setReplay(frames: Frame[] | null, rate = 1) {
    this.post({ type: "setReplay", frames, rate });
  }

  setGhostFrames(frames: Frame[] | null) {
    this.post({ type: "setGhostFrames", frames });
  }

  getFullTrace(): Promise<Frame[]> {
    return this.call<Frame[]>({ type: "getFullTrace" });
  }

  setView(name: CameraViewName) {
    this.camera.setView(name);
  }

  zoom(direction: number) {
    this.camera.zoom(direction);
  }

  getCameraPose(): SphericalPose {
    return this.camera.getPose();
  }

  setCameraPose(pose: SphericalPose) {
    this.camera.setPose(pose);
  }

  tickCamera(now: number) {
    this.camera.tick(now);
  }

  drainRing(onFrame: (frame: DecodedRingFrame, seq: number) => void): number {
    return this.ring.drain(onFrame);
  }

  latestFrame(): DecodedRingFrame | null {
    return this.ring.latest();
  }

  agentValidateInputs(): Promise<void> {
    return this.call<void>({ type: "agentValidateInputs" });
  }

  agentRunCase(
    tc: TestCase,
    phase: string,
    wantFrames: boolean,
    policyId: string,
    modelInfo: ModelInfo | null,
  ): Promise<AgentSimulated> {
    return this.call<AgentSimulated>({
      type: "agentRunCase",
      tc,
      phase,
      wantFrames,
      policyId,
      modelInfo,
    });
  }

  agentPause(paused: boolean) {
    this.post({ type: "agentPause", paused });
  }

  agentStop() {
    this.post({ type: "agentStop" });
  }

  setPreview(on: boolean, rate: number) {
    this.post({ type: "setPreview", on, rate });
  }

  setIdleGrid() {
    this.post({ type: "setIdleGrid" });
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.ro.disconnect();
    this.camera.dispose();
    this.fallbackRenderer?.dispose();
    this.fallbackRenderer = null;
    for (const [, p] of this.pending) p.reject(new Error("SimClient disposed"));
    this.pending.clear();
    try {
      this.worker.postMessage({ type: "dispose" } satisfies WorkerRequest);
    } catch {
      // ignore
    }
    this.worker.terminate();
    this.canvas.remove();
  }
}

export type { Verdict, Check, ErrorLog, ModelInfo, WorkerMode };
