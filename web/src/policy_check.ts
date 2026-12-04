// Phase 1, step 8d-2: run the policy in the browser on the SAME inputs as tests/onnx_reference.py
// and compare the 12 outputs. If they match, the .onnx file behaves the same in Python and here.
import * as ort from "onnxruntime-web/wasm";

const TOLERANCE = 1e-4; // Python and the browser both use float32, so the gap should be far smaller
const base = import.meta.env.BASE_URL;

// Where the .wasm engine files live (copied to public/ort by "sync-ort" in package.json).
ort.env.wasm.wasmPaths = { wasm: base + "ort/ort-wasm-simd-threaded.wasm" };
// One thread: more threads need special server headers that GitHub Pages does not send.
ort.env.wasm.numThreads = 1;

const out = document.getElementById("out")!;
const lines: string[] = [];
function log(text: string) {
  lines.push(text);
  out.textContent = lines.join("\n");
}

type Case = { name: string; obs: number[]; action: number[] };

async function main() {
  log(`onnxruntime-web ${ort.env.versions.web}`);
  const reference = (await (
    await fetch(base + "models/onnx_reference.json")
  ).json()) as { onnx: string; cases: Case[] };
  const session = await ort.InferenceSession.create(
    base + "models/policy.onnx",
    { executionProviders: ["wasm"] },
  );
  const inName = session.inputNames[0];
  const outName = session.outputNames[0];
  log(
    `policy loaded: input '${inName}', output '${outName}' (reference made from ${reference.onnx})`,
  );

  let worst = 0;
  for (const c of reference.cases) {
    const input = new ort.Tensor("float32", Float32Array.from(c.obs), [
      1,
      c.obs.length,
    ]);
    const result = await session.run({ [inName]: input });
    const action = result[outName].data as Float32Array;

    let diff = 0;
    for (let i = 0; i < c.action.length; i++)
      diff = Math.max(diff, Math.abs(action[i] - c.action[i]));
    worst = Math.max(worst, diff);
    log("");
    log(`${c.name}`);
    log(
      `  browser: ${Array.from(action)
        .slice(0, 6)
        .map((v) => v.toFixed(4))
        .join(" ")} ...`,
    );
    log(
      `  python : ${c.action
        .slice(0, 6)
        .map((v) => v.toFixed(4))
        .join(" ")} ...`,
    );
    log(
      `  biggest difference over all ${c.action.length} outputs: ${diff.toExponential(2)}`,
    );
  }

  log("");
  const pass = worst < TOLERANCE;
  log(
    pass
      ? `PASS: same actions in Python and in the browser (worst difference ${worst.toExponential(2)})`
      : `FAIL: worst difference ${worst.toExponential(2)} is above ${TOLERANCE}`,
  );
  document.title = pass ? "PASS" : "FAIL";
}

main().catch((e) => {
  log(`ERROR: ${e}`);
  document.title = "ERROR";
});
