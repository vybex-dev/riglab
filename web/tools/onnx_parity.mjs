// Headless Node check: runs web/public/models/onnx_reference.json through onnxruntime-web/wasm
// and verifies the outputs match the Python reference within 1e-4.
//   cd web && node tools/onnx_parity.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-web/wasm";

const TOLERANCE = 1e-4;
const here = (p) => new URL(p, import.meta.url);

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = {
  wasm: here("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm").href,
  mjs: here("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs").href,
};

const ref = JSON.parse(readFileSync(here("../public/models/onnx_reference.json"), "utf8"));
const session = await ort.InferenceSession.create(
  readFileSync(here("../public/models/policies/" + ref.onnx)),
  { executionProviders: ["wasm"] },
);
const inName = session.inputNames[0];
const outName = session.outputNames[0];

let worst = 0;
for (const c of ref.cases) {
  const input = new ort.Tensor("float32", Float32Array.from(c.obs), [1, c.obs.length]);
  const res = await session.run({ [inName]: input });
  const got = res[outName].data;
  assert.equal(got.length, c.action.length, `${c.name}: action length mismatch`);
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff = Math.max(diff, Math.abs(got[i] - c.action[i]));
  worst = Math.max(worst, diff);
  assert.ok(diff < TOLERANCE, `${c.name}: max diff ${diff} >= ${TOLERANCE}`);
  console.log(`  ok   ${c.name} (max diff ${diff.toExponential(2)})`);
}
console.log(`onnx_parity: PASS (worst ${worst.toExponential(2)})`);
