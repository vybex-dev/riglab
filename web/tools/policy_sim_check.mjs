// Headless Node behavioral tests for PhysicsCore + PolicyRunner + FallDetector + terrains/courses.
//   cd web && node tools/policy_sim_check.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-web/wasm";
import { cleanChallenge } from "../src/challenge.ts";
import { cleanCourse } from "../src/course.ts";
import { buildCourseWorld } from "../src/courseWorld.ts";
import { FallDetector } from "../src/fallDetector.ts";
import { PhysicsCore } from "../src/physicsCore.ts";
import { PolicyRunner } from "../src/policyRunner.ts";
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

async function runChallenge(rawChallenge, maxSeconds, onStep) {
  const { challenge } = cleanChallenge(rawChallenge);
  const world = buildWorld(baseXml, challenge);
  const body = await PhysicsCore.fromXml(world.xml, world.finish);
  const runner = new PolicyRunner(body.mujoco, body.model, body.data, spec, infer);
  runner.lift = world.spawnLift;
  runner.reset();
  runner.command[0] = challenge.speed_mps;
  const detector = new FallDetector(body.mujoco, body.model, body.data);
  const steps = Math.round(maxSeconds / 0.02);
  let verdict = null;
  try {
    for (let s = 0; s < steps; s++) {
      const obs = runner.buildObservation();
      assert.equal(obs.length, spec.observation.total, "observation dimension");
      for (let i = 0; i < obs.length; i++) assert.ok(Number.isFinite(obs[i]), `obs[${i}] is finite`);
      await runner.decide();
      onStep?.(s, body, runner);
      const st = runner.status();
      verdict = detector.check(runner.time, st.upright, st.height, challenge.speed_mps);
      if (verdict) break;
      if (world.goalX !== null && body.data.qpos[0] >= world.goalX) break;
    }
    return {
      x: body.data.qpos[0],
      time: runner.time,
      goalX: world.goalX,
      verdict,
    };
  } finally {
    body.dispose();
  }
}

console.log("1. Flat walking: finite 153-dim obs, upright, >= 1.8 m in 5 s");
{
  const res = await runChallenge({ ground: "flat", speed_mps: 0.6, seed: 1 }, 5);
  assert.equal(res.verdict, null, `unexpected fall: ${res.verdict?.detail}`);
  assert.ok(res.x >= 1.8, `expected x >= 1.8 m, got ${res.x.toFixed(2)} m`);
  console.log(`  ok   flat walk reached x=${res.x.toFixed(2)} m without falling`);
}

console.log("2. Stairs up (5 cm x 6 steps): reaches goal without falling");
{
  const res = await runChallenge(
    { ground: "stairs", direction: "up", rise_cm: 5, tread_cm: 35, steps: 6, speed_mps: 0.5, seed: 1 },
    10,
  );
  assert.equal(res.verdict, null, `unexpected fall on stairs: ${res.verdict?.detail}`);
  assert.ok(res.x >= res.goalX, `expected x >= ${res.goalX} m, got ${res.x.toFixed(2)} m`);
  console.log(`  ok   stairs up finished at x=${res.x.toFixed(2)} m (goal ${res.goalX.toFixed(2)} m)`);
}

console.log("3. Slope up (10 deg): reaches goal without falling");
{
  const res = await runChallenge(
    { ground: "slope", direction: "up", slope_deg: 10, speed_mps: 0.6, seed: 2 },
    14,
  );
  assert.equal(res.verdict, null, `unexpected fall on slope: ${res.verdict?.detail}`);
  assert.ok(res.x >= res.goalX, `expected x >= ${res.goalX} m, got ${res.x.toFixed(2)} m`);
  console.log(`  ok   slope up finished at x=${res.x.toFixed(2)} m (goal ${res.goalX.toFixed(2)} m)`);
}

console.log("4. Custom course with wet patch: traverses flat + stairs + wet slope");
{
  const { course } = cleanCourse({
    schema: 1,
    name: "ci-smoke",
    speed_mps: 0.5,
    grip: 1.0,
    seed: 1,
    note: "",
    pieces: [
      { type: "flat", length_m: 1.0 },
      { type: "stairs", direction: "up", rise_cm: 4, tread_cm: 35, steps: 4 },
      { type: "slope", direction: "up", run_m: 2.5, slope_deg: 7 },
    ],
    patches: [{ x0: 2.8, x1: 4.5, grip: 0.45 }],
  });
  const cw = buildCourseWorld(baseXml, course);
  const body = await PhysicsCore.fromXml(cw.xml, cw.finish);
  const runner = new PolicyRunner(body.mujoco, body.model, body.data, spec, infer);
  runner.lift = cw.spawnLift;
  runner.reset();
  runner.command[0] = course.speed_mps;
  const detector = new FallDetector(body.mujoco, body.model, body.data);
  let verdict = null;
  try {
    for (let s = 0; s < Math.round(18 / 0.02); s++) {
      await runner.decide();
      const st = runner.status();
      verdict = detector.check(runner.time, st.upright, st.height, course.speed_mps);
      if (verdict) break;
      if (cw.goalX !== null && body.data.qpos[0] >= cw.goalX) break;
    }
    assert.equal(verdict, null, `unexpected fall on course: ${verdict?.detail}`);
    assert.ok(body.data.qpos[0] >= cw.goalX, `expected x >= ${cw.goalX} m, got ${body.data.qpos[0].toFixed(2)} m`);
    console.log(`  ok   custom course finished at x=${body.data.qpos[0].toFixed(2)} m (goal ${cw.goalX.toFixed(2)} m)`);
  } finally {
    body.dispose();
  }
}

console.log("5. FallDetector detects forced lateral knockdown");
{
  const res = await runChallenge({ ground: "flat", speed_mps: 0.4, seed: 1 }, 5, (step, body) => {
    if (step === 25) {
      // Strong lateral + roll knockdown guaranteed to exceed the 70 deg tilt / contact rule.
      body.data.qvel[1] += 5.0;
      body.data.qvel[3] += 8.0;
    }
  });
  assert.ok(res.verdict !== null, "expected FallDetector to report a fall after forced knockdown");
  console.log(`  ok   fall detected at t=${res.verdict.time.toFixed(2)} s (${res.verdict.reason})`);
}

console.log("policy_sim_check: ALL PASSED");
