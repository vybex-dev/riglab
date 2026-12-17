// ONNX model loading, SHA-256 identification, contract validation, and inference wrapper for Auto agent.
import * as ort from "onnxruntime-web/wasm";
import type { PolicySpec } from "./policyRunner.ts";
import type { ModelInfo } from "./agentReport.ts";

export class AgentError extends Error {
  stage: string;
  constructor(stage: string, message: string) {
    super(message);
    this.stage = stage;
  }
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    return [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return "unavailable";
  }
}

export async function validateAndCreateSession(
  bytes: Uint8Array,
  name: string,
  spec: PolicySpec,
): Promise<{ session: ort.InferenceSession; modelInfo: ModelInfo; policyId: string; detail: string }> {
  const next = await ort.InferenceSession.create(bytes, {
    executionProviders: ["wasm"],
  });
  const input = spec.observation.total;
  const wanted = spec.action.size;
  const zero = new Float32Array(input);
  const t0 = performance.now();
  let last: Float32Array = new Float32Array(0);
  for (let i = 0; i < 30; i++) {
    const obs =
      i === 0 ? zero : Float32Array.from(zero, () => (Math.random() * 2 - 1) * 2);
    const out = await next.run({
      [next.inputNames[0]]: new ort.Tensor("float32", obs, [1, input]),
    });
    last = out[next.outputNames[0]].data as Float32Array;
    if (last.length !== wanted)
      throw new AgentError(
        "model_contract",
        `The model gives ${last.length} outputs, the robot needs ${wanted}.`,
      );
    if (!last.every(Number.isFinite))
      throw new AgentError(
        "model_contract",
        "The model returned NaN or Infinity for a normal input.",
      );
  }
  const hash = await sha256(bytes);
  const modelInfo: ModelInfo = {
    name,
    size_bytes: bytes.length,
    sha256: hash,
    input_name: next.inputNames[0],
    input_size: input,
    output_name: next.outputNames[0],
    output_size: last.length,
    inference_ms: Number(((performance.now() - t0) / 30).toFixed(3)),
  };
  return {
    session: next,
    modelInfo,
    policyId: "custom-" + hash.slice(0, 8),
    detail: `${input} inputs -> ${last.length} outputs, all finite on 30 test inputs, ${modelInfo.inference_ms} ms per call.`,
  };
}

export async function runSession(
  session: ort.InferenceSession | null,
  obs: Float32Array,
): Promise<Float32Array> {
  if (!session) throw new AgentError("inference", "no model is loaded");
  try {
    const out = await session.run({
      [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]),
    });
    return out[session.outputNames[0]].data as Float32Array;
  } catch (e) {
    throw new AgentError("inference", String((e as Error)?.message ?? e));
  }
}
