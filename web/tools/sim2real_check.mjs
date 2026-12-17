// Headless Node sim-to-real benchmark: compares v1 policy under "ideal", "noisy_sensors", and "hardware_est".
//   cd web && node tools/sim2real_check.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-web/wasm";
import { cleanChallenge } from "../src/challenge.ts";
import { FallDetector } from "../src/fallDetector.ts";
import { PhysicsCore } from "../src/physicsCore.ts";
import { PolicyRunner } from "../src/policyRunner.ts";
import { makeSensorConfig } from "../src/sensorModel.ts";
import { buildWorld } from "../src/terrain.ts";

const here = (p) => new URL(p, import.meta.url);
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = {
  wasm: here("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm").href,
  mjs: here("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs").href,
};

const baseXml = readFileSync(here("../public/models/riglab.xml"), "utf8");
const spec = JSON.parse(readFileSync(here("../public/models/policy_spec.json"), "utf8"));
const manifest = JSON.parse(readFileSync(here("../public/models/policies.json"), "utf8"));
const file = manifest.versions.find((v) => v.id === manifest.default).file;
const session = await ort.InferenceSession.create(
  readFileSync(here("../public/models/policies/" + file)),
  { executionProviders: ["wasm"] },
);
const infer = async (obs) => {
  const r = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]) });
  return r[session.outputNames[0]].data;
};

const SCENARIOS = [
  { name: "flat-walk", raw: { ground: "flat", speed_mps: 0.6, seed: 1 }, maxS: 6 },
  { name: "stairs-up-5cm", raw: { ground: "stairs", direction: "up", rise_cm: 5, tread_cm: 35, steps: 6, speed_mps: 0.5, seed: 1 }, maxS: 10 },
  { name: "slope-up-10deg", raw: { ground: "slope", direction: "up", slope_deg: 10, speed_mps: 0.6, seed: 2 }, maxS: 14 },
  { name: "rough-2cm", raw: { ground: "rough", rough_cm: 2, speed_mps: 0.5, seed: 1 }, maxS: 24 },
];

const PRESETS = ["ideal", "noisy_sensors", "hardware_est"];

async function evalScenario(sc, preset) {
  const { challenge } = cleanChallenge(sc.raw);
  const world = buildWorld(baseXml, challenge);
  const body = await PhysicsCore.fromXml(world.xml, world.finish);
  const sensorCfg = makeSensorConfig(preset, challenge.seed);
  const runner = new PolicyRunner(body.mujoco, body.model, body.data, spec, infer, sensorCfg);
  runner.lift = world.spawnLift;
  runner.reset();
  runner.command[0] = challenge.speed_mps;
  if (preset !== "ideal") runner.sensorDelaySteps = 1; // 20 ms sensor/pipeline latency
  const detector = new FallDetector(body.mujoco, body.model, body.data);
  const steps = Math.round(sc.maxS / 0.02);
  let verdict = null;
  let finished = false;
  try {
    for (let s = 0; s < steps; s++) {
      await runner.decide();
      const st = runner.status();
      verdict = detector.check(runner.time, st.upright, st.height, challenge.speed_mps);
      if (verdict) break;
      if (world.goalX !== null && body.data.qpos[0] >= world.goalX) {
        finished = true;
        break;
      }
    }
    const diag = runner.sensorModel.diagnostics();
    return {
      ok: !verdict && (world.goalX === null || finished),
      x: body.data.qpos[0],
      time: runner.time,
      reason: verdict?.reason ?? (finished ? "finished" : "survived"),
      velRmseMps: diag.velRmseMps,
      staleScanFrac: diag.staleScanFrac,
    };
  } finally {
    body.dispose();
  }
}

console.log("Sim-to-real sensitivity check across sensor presets:");
const byPreset = {};
for (const preset of PRESETS) {
  let passed = 0;
  const rows = [];
  for (const sc of SCENARIOS) {
    const r = await evalScenario(sc, preset);
    if (r.ok) passed++;
    rows.push(r);
    console.log(
      `  [${preset.padEnd(13)}] ${sc.name.padEnd(15)} ok=${String(r.ok).padEnd(5)} x=${r.x.toFixed(2)}m ` +
      `t=${r.time.toFixed(2)}s (${r.reason}) velRMSE=${r.velRmseMps.toFixed(3)}m/s staleScan=${(r.staleScanFrac * 100).toFixed(0)}%`,
    );
  }
  byPreset[preset] = { passed, rows };
}

// Verify ideal baseline passes all 4 scenarios, and hardware_est activates kinematic velocity + forward scan
assert.equal(byPreset.ideal.passed, SCENARIOS.length, "ideal preset must pass all scenarios");
const hwWalk = byPreset.hardware_est.rows[0];
assert.ok(hwWalk.staleScanFrac > 0.3, `expected behind-torso elevation map memory (>30% stale cells), got ${hwWalk.staleScanFrac}`);
assert.ok(hwWalk.velRmseMps > 0 && hwWalk.velRmseMps < 0.5, `expected bounded kinematic velocity error (<0.5 m/s), got ${hwWalk.velRmseMps}`);
console.log(
  `\nsim2real_check: PASS (ideal ${byPreset.ideal.passed}/${SCENARIOS.length}, ` +
  `noisy ${byPreset.noisy_sensors.passed}/${SCENARIOS.length}, ` +
  `hardware_est ${byPreset.hardware_est.passed}/${SCENARIOS.length})`,
);
