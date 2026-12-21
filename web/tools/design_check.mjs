// The real policy must get through two offset walls on autopilot.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-web/wasm";
import { cleanCourse } from "../src/course.ts";
import { buildCourseWorld } from "../src/courseWorld.ts";
import { designPilot, steer } from "../src/designPilot.ts";
import { FallDetector } from "../src/fallDetector.ts";
import { PhysicsCore } from "../src/physicsCore.ts";
import { PolicyRunner } from "../src/policyRunner.ts";

const here = (p) => new URL(p, import.meta.url);
ort.env.wasm.numThreads = 1;
const session = await ort.InferenceSession.create(readFileSync(here("../public/models/policies/riglab_rough_8250.onnx")), { executionProviders: ["wasm"] });
const infer = async (obs) => (await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]) }))[session.outputNames[0]].data;

const wall = (x, y) => ({ x, y, z: 0, length: 0.3, width: 3.4, height: 0.6, tilt_deg: 0, avoid: 1 });
const { course } = cleanCourse({ pieces: [{ type: "flat", length_m: 7 }], blocks: [wall(2.5, -1.3), wall(5.5, 1.3)] });
const world = buildCourseWorld(readFileSync(here("../public/models/riglab.xml"), "utf8"), course);
const body = await PhysicsCore.fromXml(world.xml, world.finish);
const runner = new PolicyRunner(body.mujoco, body.model, body.data, JSON.parse(readFileSync(here("../public/models/policy_spec.json"), "utf8")), infer);
runner.reset();
const detector = new FallDetector(body.mujoco, body.model, body.data);
const pilot = designPilot(course.blocks, world.goalX);
assert.ok(pilot, "a free path exists");
let verdict = null;
while (!verdict && runner.time < 60 && body.data.qpos[0] < world.goalX) {
  const c = steer(pilot, body.data.qpos);
  runner.command[0] = c.speed;
  runner.command[2] = c.turn;
  await runner.decide();
  const s = runner.status();
  verdict = detector.check(runner.time, s.upright, s.height, 0.2);
}
console.log(`design_check: x=${body.data.qpos[0].toFixed(2)} of ${world.goalX.toFixed(2)} m, t=${runner.time.toFixed(1)} s, ${verdict?.detail ?? "no fall"}`);
assert.equal(verdict, null);
assert.ok(body.data.qpos[0] >= world.goalX, "reached the finish");
body.dispose();
