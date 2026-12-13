// Room safety stage 2, headless: the same 20-variation test the page runs, printed as text.
//   cd web && node tools/room_batch.mjs ["a sentence"]
// Same code as the page (src/roomBatch.ts), so the numbers match. Needs Node 22.18+.
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-web/wasm";
import { EXAMPLE_SENTENCE, parseRoomSentence } from "../src/roomSpec.ts";
import { describeRun, reportText, runBatch, worstRun } from "../src/roomBatch.ts";

const here = (p) => new URL(p, import.meta.url);
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = { wasm: here("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm").href, mjs: here("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs").href };
const baseXml = readFileSync(here("../public/models/riglab.xml"), "utf8");
const policySpec = JSON.parse(readFileSync(here("../public/models/policy_spec.json"), "utf8"));
const manifest = JSON.parse(readFileSync(here("../public/models/policies.json"), "utf8"));
const file = manifest.versions.find((v) => v.id === manifest.default).file;
const session = await ort.InferenceSession.create(readFileSync(here("../public/models/policies/" + file)), { executionProviders: ["wasm"] });
const infer = async (obs) => { const r = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]) }); return r[session.outputNames[0]].data; };

const sentence = process.argv[2] ?? EXAMPLE_SENTENCE;
const room = parseRoomSentence(sentence).spec;
const t0 = performance.now();
const results = await runBatch({ baseXml, policySpec, infer, room, onProgress: (d, t, r) => console.error(`  ${d}/${t} ${describeRun(r)}`) });
console.log(reportText(results, room, sentence));
const w = worstRun(results);
console.log("\nWorst run: " + (w ? describeRun(w) : "-"));
console.log(`(${((performance.now() - t0) / 1000).toFixed(0)} s wall clock)`);
