// Typed message protocol between the UI main thread (simClient.ts) and the simulation/render Web Worker (simWorker.ts).
// Pure TypeScript types only — zero runtime imports of Three.js, MuJoCo, or ONNX Runtime.
import type { Challenge } from "./challenge.ts";
import type { Course } from "./course.ts";
import type { CrashRecord, Frame } from "./crashLog.ts";
import type { Verdict } from "./fallDetector.ts";
import type { SphericalPose } from "./orbitCamera.ts";
import type { OrtBackend } from "./ortEp.ts";
import type { PolicySpec } from "./policyRunner.ts";
import type { SensorPreset } from "./sensorModel.ts";
import type { TestCase } from "./agentPlan.ts";
import type { Check, ErrorLog, ModelInfo, RunResult } from "./agentReport.ts";

export type WorkerMode = "challenge" | "compare" | "agent";

export type ScriptPayload = {
  speedChanges: { t: number; speed_mps: number }[];
  shoves: { t: number; force_n: number }[];
  recordTime: number;
  recordReason: string;
  regression?: boolean;
};

export type AgentSimulated = {
  result: RunResult;
  crash: CrashRecord | null;
  error: ErrorLog | null;
};

export type WorkerRequest =
  | {
      id: number;
      type: "init";
      baseUrl: string;
      mujocoWasmUrl: string;
      baseXml: string;
      spec: PolicySpec;
      mode: WorkerMode;
      canvas?: OffscreenCanvas;
      sharedRing?: ArrayBufferLike;
      shared: boolean;
      width: number;
      height: number;
      dpr: number;
      reduceMotion: boolean;
    }
  | {
      id: number;
      type: "loadPolicy";
      bytes: ArrayBuffer;
      name: string;
      validate?: boolean;
    }
  | {
      id: number;
      type: "loadWorld";
      kind: "challenge";
      challenge: Challenge;
      massScale?: number;
      motorScale?: number;
      turnRate?: number;
      sensorDelaySteps?: number;
      sensorPreset?: SensorPreset;
      showScan?: boolean;
    }
  | {
      id: number;
      type: "loadWorld";
      kind: "course";
      course: Course;
      massScale?: number;
      motorScale?: number;
      turnRate?: number;
      sensorDelaySteps?: number;
      sensorPreset?: SensorPreset;
      showScan?: boolean;
    }
  | { id: number; type: "getFullTrace" }
  | { id: number; type: "agentValidateInputs" }
  | {
      id: number;
      type: "agentRunCase";
      tc: TestCase;
      phase: string;
      wantFrames: boolean;
      policyId: string;
      modelInfo: ModelInfo | null;
    }
  | { type: "setRunning"; running: boolean }
  | { type: "reset"; speed?: number }
  | { type: "setRate"; rate: number }
  | { type: "setCommand"; speed?: number; turnRate?: number }
  | { type: "setSimParams"; massScale: number; motorScale: number }
  | { type: "setSensorDelay"; steps: number }
  | { type: "setSensorPreset"; preset: SensorPreset }
  | { type: "setShowScan"; show: boolean }
  | { type: "setStopOnFail"; stopOnFail: boolean }
  | { type: "setMaxSim"; maxSim: number | null }
  | { type: "setAutoShove"; everyS: number; forceN: number }
  | { type: "shove"; forceN: number; decisions?: number }
  | { type: "setScript"; script: ScriptPayload | null }
  | { type: "setReplay"; frames: Frame[] | null; startedAt?: number; rate?: number }
  | { type: "setGhostFrames"; frames: Frame[] | null }
  | { type: "setCamera"; pose: SphericalPose }
  | { type: "resize"; width: number; height: number; dpr: number }
  | { type: "setPreview"; on: boolean; rate: number }
  | { type: "agentPause"; paused: boolean }
  | { type: "agentStop" }
  | { type: "setIdleGrid" }
  | { type: "dispose" };

export type InitReplyData = {
  hasWebGl: boolean;
  offscreen: boolean;
  shared: boolean;
};

export type LoadPolicyReplyData = {
  backend: OrtBackend;
  label: string;
  detail: string;
  ortVersion: string;
  modelInfo?: ModelInfo;
  policyId?: string;
  contractDetail?: string;
};

export type LoadWorldReplyData = {
  goalX: number | null;
  spawnLift: number;
  finishZ: number;
  nq: number;
  qpos: number[];
};

export type WorkerEvent =
  | { type: "reply"; id: number; ok: true; data?: unknown }
  | { type: "reply"; id: number; ok: false; error: string; stage?: string }
  | { type: "bootPart"; part: "mujoco" | "ort"; state: "on" | "ok"; loaded: number; total: number }
  | { type: "epSelected"; backend: OrtBackend; label: string; detail: string; ortVersion: string }
  | { type: "ringSlot"; slot: Float32Array }
  | { type: "renderPose"; qpos: number[]; scanStarts?: Float32Array; scanHits?: Float32Array }
  | {
      type: "verdict";
      verdict: Verdict;
      last2s: Frame[];
      lastScan: number[];
      slipMaxMps: number | null;
      scriptMatched: boolean | null;
    }
  | { type: "finished"; time: number; scriptMatched: boolean | null }
  | { type: "timedOut"; time: number }
  | { type: "scriptMatched"; matched: boolean }
  | { type: "scriptSpeed"; speed_mps: number }
  | { type: "stopped" }
  | { type: "agentProgress"; timeLabel: string; status?: string }
  | {
      type: "agentCheck";
      check: Check;
      status: string;
      error?: Omit<ErrorLog, "id" | "created">;
    }
  | { type: "error"; message: string };
