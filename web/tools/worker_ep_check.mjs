// Headless Node check for ringBuffer (SharedArrayBuffer + non-shared fallback),
// orbitCamera spherical math, and ortEp fallback chain (webgpu -> webgl -> wasm).
//   cd web && node tools/worker_ep_check.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  allocateRingBuffer,
  FLAG_DONE,
  FLAG_RUNNING,
  ObservationRingReader,
  ObservationRingWriter,
  RING_ACT_SIZE,
  RING_OBS_SIZE,
} from "../src/ringBuffer.ts";
import {
  CAMERA_VIEWS,
  cartesianToSpherical,
  clampSpherical,
  sphericalToCartesian,
} from "../src/orbitCamera.ts";
import {
  createPolicySessionWithFallback,
  detectPreferredBackends,
  EP_LABEL,
  ResilientPolicySession,
} from "../src/ortEp.ts";

const here = (p) => new URL(p, import.meta.url);
let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`  ok   ${name}`);
};

await test("SharedArrayBuffer ring buffer writes and drains frames atomically", () => {
  const bytesNeeded = 16 + 4 * 216 * 4;
  const sab = new SharedArrayBuffer(bytesNeeded);
  const ctrl = new Int32Array(sab, 0, 4);
  ctrl[2] = 4; // capacity
  ctrl[3] = 216; // stride
  const writer = new ObservationRingWriter(sab, true);
  const reader = new ObservationRingReader(sab, true);

  for (let s = 1; s <= 7; s++) {
    const obs = Float32Array.from({ length: RING_OBS_SIZE }, (_, i) => s + i * 0.01);
    const action = Float32Array.from({ length: RING_ACT_SIZE }, (_, i) => (i - 6) * 0.1 * s);
    const qpos = [s * 0.1, 0, 0.36, 1, 0, 0, 0];
    const slot = writer.push({
      time: s * 0.02,
      x: s * 0.1,
      y: 0,
      z: 0.36,
      vx: 0.5,
      upright: 0.99,
      height: 0.36,
      leftEffort: 0.4,
      rightEffort: 0.6,
      leftSlip: s % 2 === 0,
      rightSlip: false,
      shoveActive: s === 3,
      flags: s === 7 ? FLAG_DONE : FLAG_RUNNING,
      steps: s,
      goalX: 5.0,
      obs,
      action,
      qpos,
    });
    assert.equal(slot, null, "SAB mode does not allocate fallback slot");
  }

  const drained = [];
  reader.drain((f) => {
    drained.push({
      steps: f.steps,
      x: f.x,
      obs0: f.obs[0],
      act0: f.action[0],
      q2: f.qpos[2],
      flags: f.flags,
      leftSlip: f.leftSlip,
      shove: f.shoveActive,
      goalX: f.goalX,
    });
  });
  // Capacity is 4, so the latest 4 of 7 frames (steps 4..7) are retained.
  assert.deepEqual(
    drained.map((d) => d.steps),
    [4, 5, 6, 7],
  );
  assert.ok(Math.abs(drained[0].obs0 - 4) < 1e-5);
  assert.ok(Math.abs(drained[3].q2 - 0.36) < 1e-5);
  assert.equal(drained[0].leftSlip, true);
  assert.equal(drained[3].flags, FLAG_DONE);
  assert.equal(drained[3].goalX, 5.0);
});

await test("Non-shared fallback ring buffer transfers slots cleanly", () => {
  const { buffer, shared } = allocateRingBuffer(8, true);
  assert.equal(shared, false);
  const writer = new ObservationRingWriter(buffer, false);
  const { buffer: readerBuf } = allocateRingBuffer(8, true);
  const reader = new ObservationRingReader(readerBuf, false);

  for (let s = 1; s <= 3; s++) {
    const slot = writer.push({
      time: s * 0.02,
      x: s * 0.25,
      y: 0,
      z: 0.35,
      vx: 0.7,
      upright: 1,
      height: 0.35,
      leftEffort: 0.2,
      rightEffort: 0.3,
      leftSlip: false,
      rightSlip: s === 2,
      shoveActive: false,
      flags: FLAG_RUNNING,
      steps: s,
      goalX: null,
      obs: new Float32Array(RING_OBS_SIZE).fill(s),
      action: new Float32Array(RING_ACT_SIZE).fill(-s),
      qpos: [s * 0.25, 0, 0.35, 1, 0, 0, 0],
    });
    assert.ok(slot instanceof Float32Array);
    reader.pushFallback(slot);
  }

  const steps = [];
  reader.drain((f) => {
    steps.push(f.steps);
    assert.equal(f.goalX, null);
  });
  assert.deepEqual(steps, [1, 2, 3]);
  const latest = reader.latest();
  assert.ok(latest && latest.steps === 3 && Math.abs(latest.x - 0.75) < 1e-5);
});

await test("OrbitCamera spherical/cartesian conversion and clamping", () => {
  for (const [name, vec] of Object.entries(CAMERA_VIEWS)) {
    const sph = clampSpherical(cartesianToSpherical(vec[0], vec[1], vec[2]));
    const back = sphericalToCartesian(sph);
    assert.ok(Math.hypot(back[0] - vec[0], back[1] - vec[1], back[2] - vec[2]) < 1e-4, `view ${name}`);
  }
  const clamped = clampSpherical({ radius: 99, phi: 3.1, theta: 1 });
  assert.equal(clamped.radius, 9.0);
  assert.ok(clamped.phi <= Math.PI / 2 - 0.03 + 1e-9);
});

await test("ONNX EP fallback chain (webgpu -> webgl -> wasm) runs reference parity", async () => {
  const order = await detectPreferredBackends();
  assert.equal(order[order.length - 1], "wasm");

  const ref = JSON.parse(readFileSync(here("../public/models/onnx_reference.json"), "utf8"));
  const modelBytes = new Uint8Array(readFileSync(here("../public/models/policies/" + ref.onnx)));
  const tried = [];
  const res = await ResilientPolicySession.create(modelBytes, {
    baseUrl: here("../public/").href,
    obsSize: ref.cases[0].obs.length,
    actionSize: ref.cases[0].action.length,
    preferredOrder: ["webgpu", "webgl", "wasm"],
    loadWasmBinary: async (url) => new Uint8Array(readFileSync(new URL(url))),
    onBackendTried: (backend, ok) => tried.push({ backend, ok }),
  });
  try {
    assert.equal(res.backend, "wasm");
    assert.equal(EP_LABEL[res.backend], "WASM");
    assert.equal(tried.length, 3);
    assert.deepEqual(
      tried.map((t) => [t.backend, t.ok]),
      [
        ["webgpu", false],
        ["webgl", false],
        ["wasm", true],
      ],
    );
    const out = await res.run(Float32Array.from(ref.cases[0].obs));
    let worst = 0;
    for (let i = 0; i < out.length; i++) worst = Math.max(worst, Math.abs(out[i] - ref.cases[0].action[i]));
    assert.ok(worst < 1e-4, `expected parity diff < 1e-4, got ${worst}`);
  } finally {
    await res.release();
  }
});

console.log(`\nworker_ep_check: PASS (${passed} checks)`);
