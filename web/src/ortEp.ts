// ONNX Runtime Web execution provider selection: WebGPU -> WebGL -> WASM fallback.
// Selected at boot (and recoverable on GPU device loss) with a visible badge label for the UI.
// Headless Node parity tests keep importing "onnxruntime-web/wasm" directly.
import type * as ortTypes from "onnxruntime-web";

export type OrtBackend = "webgpu" | "webgl" | "wasm";

export type OrtModule = typeof ortTypes;

export type OrtSessionResult = {
  ort: OrtModule;
  session: ortTypes.InferenceSession;
  backend: OrtBackend;
  label: string;
  detail: string;
  ortVersion: string;
};

export type EpOptions = {
  baseUrl: string;
  obsSize: number;
  actionSize?: number;
  preferredOrder?: OrtBackend[];
  loadWasmBinary?: (url: string, backend: "webgpu" | "wasm") => Promise<Uint8Array | undefined>;
  onBackendTried?: (backend: OrtBackend, ok: boolean, reason?: string) => void;
};

type GpuLike = {
  requestAdapter?: (opts?: { powerPreference?: "high-performance" | "low-power" }) => Promise<unknown | null>;
};

export const EP_LABEL: Record<OrtBackend, string> = {
  webgpu: "WebGPU",
  webgl: "WebGL",
  wasm: "WASM",
};

export const EP_DETAIL: Record<OrtBackend, string> = {
  webgpu: "ONNX Runtime WebGPU execution provider (GPU compute)",
  webgl: "ONNX Runtime WebGL execution provider (WebGPU unavailable)",
  wasm: "ONNX Runtime WebAssembly SIMD execution provider (CPU fallback)",
};

const moduleCache = new Map<OrtBackend, Promise<OrtModule>>();
const configuredBackend = new WeakMap<OrtModule, OrtBackend>();

/** Probe whether a WebGPU adapter can actually be acquired on this device. */
export async function probeWebGpu(): Promise<boolean> {
  if (typeof navigator === "undefined" || !("gpu" in navigator)) return false;
  const gpu = (navigator as Navigator & { gpu?: GpuLike }).gpu;
  if (!gpu?.requestAdapter) return false;
  try {
    const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
    return adapter !== null && adapter !== undefined;
  } catch {
    return false;
  }
}

/** Probe whether WebGL2/WebGL context creation works in the current thread (Worker or Window). */
export function probeWebGl(): boolean {
  try {
    if (typeof OffscreenCanvas !== "undefined") {
      const c = new OffscreenCanvas(1, 1);
      return Boolean(c.getContext("webgl2") ?? c.getContext("webgl"));
    }
    if (typeof document !== "undefined") {
      const c = document.createElement("canvas");
      return Boolean(c.getContext("webgl2") ?? c.getContext("webgl"));
    }
    return false;
  } catch {
    return false;
  }
}

/** Determine the candidate EP order at boot: webgpu -> webgl -> wasm. */
export async function detectPreferredBackends(): Promise<OrtBackend[]> {
  const order: OrtBackend[] = [];
  if (await probeWebGpu()) order.push("webgpu");
  if (probeWebGl()) order.push("webgl");
  order.push("wasm");
  return order;
}

/** Lazily import the matching onnxruntime-web backend entrypoint. */
export function loadOrtModule(backend: OrtBackend): Promise<OrtModule> {
  const existing = moduleCache.get(backend);
  if (existing) return existing;
  const p: Promise<OrtModule> = (
    backend === "webgpu"
      ? import("onnxruntime-web/webgpu")
      : backend === "webgl"
        ? import("onnxruntime-web/webgl")
        : import("onnxruntime-web/wasm")
  ).then((m) => m as unknown as OrtModule);
  moduleCache.set(
    backend,
    p.catch((err) => {
      moduleCache.delete(backend);
      throw err;
    }),
  );
  return moduleCache.get(backend)!;
}

/** Configure ort.env flags for the chosen backend (ort.env.webgpu / webgl / wasm). */
export async function configureOrtEnv(
  ort: OrtModule,
  backend: OrtBackend,
  baseUrl: string,
  loadWasmBinary?: EpOptions["loadWasmBinary"],
): Promise<void> {
  const root = baseUrl.endsWith("/") ? baseUrl : baseUrl + "/";
  if (backend === "webgpu") {
    if (ort.env.webgpu) {
      ort.env.webgpu.powerPreference = "high-performance";
    }
    const wasmUrl = root + "ort/ort-wasm-simd-threaded.asyncify.wasm";
    const mjsUrl = root + "ort/ort-wasm-simd-threaded.asyncify.mjs";
    ort.env.wasm.wasmPaths = { wasm: wasmUrl, mjs: mjsUrl };
    ort.env.wasm.numThreads = 1;
    if (loadWasmBinary && (!ort.env.wasm.wasmBinary || configuredBackend.get(ort) !== "webgpu")) {
      const bin = await loadWasmBinary(wasmUrl, "webgpu");
      if (bin) {
        ort.env.wasm.wasmBinary = bin;
        configuredBackend.set(ort, "webgpu");
      }
    }
    return;
  }
  if (backend === "webgl") {
    if (ort.env.webgl) {
      ort.env.webgl.contextId = "webgl2";
    }
    return;
  }
  const wasmUrl = root + "ort/ort-wasm-simd-threaded.wasm";
  const mjsUrl = root + "ort/ort-wasm-simd-threaded.mjs";
  ort.env.wasm.wasmPaths = { wasm: wasmUrl, mjs: mjsUrl };
  ort.env.wasm.numThreads = 1;
  if (loadWasmBinary && (!ort.env.wasm.wasmBinary || configuredBackend.get(ort) !== "wasm")) {
    const bin = await loadWasmBinary(wasmUrl, "wasm");
    if (bin) {
      ort.env.wasm.wasmBinary = bin;
      configuredBackend.set(ort, "wasm");
    }
  }
}

/** Create an InferenceSession trying WebGPU -> WebGL -> WASM and verifying 1 warmup inference. */
export async function createPolicySessionWithFallback(
  bytes: Uint8Array,
  opts: EpOptions,
): Promise<OrtSessionResult> {
  const candidates = opts.preferredOrder ?? (await detectPreferredBackends());
  const errors: string[] = [];

  for (const backend of candidates) {
    let session: ortTypes.InferenceSession | null = null;
    try {
      const ort = await loadOrtModule(backend);
      await configureOrtEnv(ort, backend, opts.baseUrl, opts.loadWasmBinary);
      session = await ort.InferenceSession.create(bytes, {
        executionProviders: [backend],
      });
      // Warmup / validate 1 inference so unsupported shaders/ops or dead adapters fall back cleanly.
      const obs = new Float32Array(opts.obsSize);
      const outMap = await session.run({
        [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, opts.obsSize]),
      });
      const out = outMap[session.outputNames[0]].data as Float32Array;
      if (opts.actionSize !== undefined && out.length !== opts.actionSize) {
        throw new Error(`unexpected output length ${out.length}, expected ${opts.actionSize}`);
      }
      for (let i = 0; i < out.length; i++) {
        if (!Number.isFinite(out[i])) throw new Error(`non-finite warmup output at index ${i}`);
      }
      opts.onBackendTried?.(backend, true);
      const ortVersion = String(
        (ort.env as unknown as { versions?: { common?: string } }).versions?.common ?? "",
      );
      return {
        ort,
        session,
        backend,
        label: EP_LABEL[backend],
        detail: EP_DETAIL[backend],
        ortVersion,
      };
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      errors.push(`${backend}: ${msg}`);
      opts.onBackendTried?.(backend, false, msg);
      if (session) {
        try {
          await session.release();
        } catch {
          // ignore release failure on broken backend
        }
      }
    }
  }

  throw new Error(`Failed to initialize ONNX Runtime on all backends (${errors.join("; ")})`);
}

/**
 * Stateful session runner that transparently recreates the session on the next fallback backend
 * (webgpu -> webgl -> wasm) if a GPU run fails mid-simulation (e.g. WebGPU device loss).
 */
export class ResilientPolicySession {
  private bytes: Uint8Array;
  private opts: EpOptions;
  private current: OrtSessionResult;
  private onBackendChange?: (res: OrtSessionResult) => void;
  private recovering: Promise<void> | null = null;

  private constructor(
    bytes: Uint8Array,
    opts: EpOptions,
    initial: OrtSessionResult,
    onBackendChange?: (res: OrtSessionResult) => void,
  ) {
    this.bytes = bytes;
    this.opts = opts;
    this.current = initial;
    this.onBackendChange = onBackendChange;
  }

  static async create(
    bytes: Uint8Array,
    opts: EpOptions,
    onBackendChange?: (res: OrtSessionResult) => void,
  ): Promise<ResilientPolicySession> {
    const initial = await createPolicySessionWithFallback(bytes, opts);
    return new ResilientPolicySession(bytes, opts, initial, onBackendChange);
  }

  get info(): OrtSessionResult {
    return this.current;
  }

  get session(): ortTypes.InferenceSession {
    return this.current.session;
  }

  get backend(): OrtBackend {
    return this.current.backend;
  }

  async run(obs: Float32Array): Promise<Float32Array> {
    if (this.recovering) await this.recovering;
    try {
      const { ort, session } = this.current;
      const out = await session.run({
        [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]),
      });
      return out[session.outputNames[0]].data as Float32Array;
    } catch (err) {
      const order: OrtBackend[] =
        this.current.backend === "webgpu"
          ? ["webgl", "wasm"]
          : this.current.backend === "webgl"
            ? ["wasm"]
            : [];
      if (order.length === 0) throw err;

      if (!this.recovering) {
        this.recovering = (async () => {
          const prev = this.current.session;
          const next = await createPolicySessionWithFallback(this.bytes, {
            ...this.opts,
            preferredOrder: order,
          });
          this.current = next;
          try {
            await prev.release();
          } catch {
            // ignore
          }
          this.onBackendChange?.(next);
        })().finally(() => {
          this.recovering = null;
        });
      }
      await this.recovering;
      const { ort, session } = this.current;
      const out = await session.run({
        [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]),
      });
      return out[session.outputNames[0]].data as Float32Array;
    }
  }

  async release(): Promise<void> {
    try {
      await this.current.session.release();
    } catch {
      // ignore
    }
  }
}
