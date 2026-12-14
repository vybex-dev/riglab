// Room safety: checks you can re-run any time, without a browser.
//   cd web && node tools/room_check.mjs            (about a minute)
//   node tools/room_check.mjs --nav 60             (more navigation runs)
// Needs Node 22.18+ (it reads the .ts files directly). On Node 22.6-22.17 add --experimental-strip-types.
// It checks: the sentence reader, the layout rules over many seeds, the people's hard rules, that the
// robot's height scan sees only the floor (never furniture or people), and that the humanoid can walk
// to the goal among furniture with no people. It exits with code 1 if anything fails.
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-web/wasm";
import { PolicyRunner } from "../src/policyRunner.ts";
import { PhysicsBody } from "../src/physicsBody.ts";
import { parseRoomSentence, describeSpec } from "../src/roomSpec.ts";
import { buildLayout, checkLayout } from "../src/roomLayout.ts";
import { Crowd, PERSON_RADIUS } from "../src/roomPeople.ts";
import { distToRect } from "../src/roomPlan.ts";
import { RoomSim } from "../src/roomSim.ts";
import { carefulLimit, CAREFUL } from "../src/roomPilot.ts";
import { buildRoomBody, placeRobot, writePeople } from "../src/roomWorld.ts";

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? Number(process.argv[i + 1]) : dflt; };
const NAV = arg("--nav", 20);
const here = (p) => new URL(p, import.meta.url);

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = { wasm: here("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm").href, mjs: here("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs").href };
const xml = readFileSync(here("../public/models/riglab.xml"), "utf8");
const spec = JSON.parse(readFileSync(here("../public/models/policy_spec.json"), "utf8"));
const manifest = JSON.parse(readFileSync(here("../public/models/policies.json"), "utf8"));
const file = manifest.versions.find((v) => v.id === manifest.default).file;
const session = await ort.InferenceSession.create(readFileSync(here("../public/models/policies/" + file)), { executionProviders: ["wasm"] });
const infer = async (obs) => { const r = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]) }); return r[session.outputNames[0]].data; };

let failed = 0;
const ok = (cond, msg) => { console.log((cond ? "  ok   " : "  FAIL ") + msg); if (!cond) failed++; };
const SENTENCE = "a 6 by 8 m room with 2 tables, 5 chairs and 4 people";

console.log("1. sentence reader");
{
  const r = parseRoomSentence(SENTENCE).spec;
  ok(r.size_a_m === 6 && r.size_b_m === 8 && r.counts.table === 2 && r.counts.chair === 5 && r.people === 4, `"${SENTENCE}" -> ${describeSpec(r)}`);
  const big = parseRoomSentence("a 30 by 40 m hall with 50 chairs and 20 people");
  ok(big.spec.size_a_m === 12 && big.spec.counts.chair === 12 && big.spec.people === 8 && big.changes.length >= 3, "oversized request is clamped, with the changes listed");
  ok(parseRoomSentence("a 5 by 5 m room with no people").spec.people === 0, '"no people" gives 0 people');
}

console.log("2. layouts (200 seeds x 3 rooms): no overlap, inside walls, start and goal free, free path");
{
  let bad = 0;
  for (const s of [SENTENCE, "a 4 by 4 m room with 2 tables, 4 chairs, 1 sofa and 1 shelf", "a 3 by 10 m room with 2 tables, 4 chairs and 2 boxes"]) {
    const rs = parseRoomSentence(s).spec;
    for (let seed = 1; seed <= 200; seed++) { const b = checkLayout(buildLayout(rs, seed)); if (b.length) { bad++; console.log("     ", s, "seed", seed, b); } }
    const again = JSON.stringify(buildLayout(rs, 7).items) === JSON.stringify(buildLayout(rs, 7).items);
    ok(again, "same spec and seed give the same room");
  }
  ok(bad === 0, `no rule broken in 600 layouts (${bad} broken)`);
}

console.log("3. people: never inside furniture, walls or each other (40 seeds x 120 s)");
{
  const rs = parseRoomSentence(SENTENCE).spec;
  let inside = 0, overlap = 0, outside = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const l = buildLayout(rs, seed); const c = new Crowd(l, 4, seed);
    for (let k = 0; k < 6000; k++) {
      c.step(0.02);
      for (const p of c.people) {
        if (p.x < PERSON_RADIUS - 1e-6 || p.x > l.length - PERSON_RADIUS + 1e-6 || Math.abs(p.y) > l.width / 2 - PERSON_RADIUS + 1e-6) outside++;
        for (const r of l.items) if (distToRect(p.x, p.y, r) < PERSON_RADIUS - 1e-3) inside++;
      }
      for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) if (Math.hypot(c.people[i].x - c.people[j].x, c.people[i].y - c.people[j].y) < 2 * PERSON_RADIUS - 1e-3) overlap++;
    }
  }
  ok(inside === 0 && overlap === 0 && outside === 0, `in furniture ${inside}, overlapping each other ${overlap}, outside walls ${outside}`);
}

console.log("4. the height scan sees the floor only");
{
  // The scan's rays start at the torso and go straight down, at most 1.0 m. To prove that furniture and people
  // are invisible to them, the robot is held (not simulated) ABOVE a table, and above a person, so that a
  // ray that could see them would hit them. Then the same test is repeated with the object put into the
  // scan's geom group on purpose (a control): it must now change the scan, otherwise the test proves nothing.
  const rs = parseRoomSentence(SENTENCE).spec;
  const layout = buildLayout(rs, 3);
  const crowd = new Crowd(layout, 4, 3);
  const rb = await buildRoomBody(xml, layout, 4);
  const runner = new PolicyRunner(rb.body.mujoco, rb.body.model, rb.body.data, spec, infer);
  const m = rb.body.model;
  const MAXD = spec.ground_samples.max_distance_m;
  const scanAt = (x, y, z) => {
    rb.body.data.qpos[0] = x; rb.body.data.qpos[1] = y; rb.body.data.qpos[2] = z;
    writePeople(rb, crowd);
    rb.body.mujoco.mj_forward(m, rb.body.data);
    runner.buildObservation();
    return runner.lastScan();
  };
  runner.reset(); placeRobot(rb, layout);
  const geomOf = (pred) => [...rb.targets.entries()].find(([, t]) => pred(t))[0];
  const group3 = []; for (let g = 0; g < m.ngeom; g++) if (m.geom_group[g] === 3) group3.push(g);
  ok(group3.length === 1, `only the floor is in the scan's geom group (found ${group3.length})`);

  const table = layout.items.find((i) => i.kind === "table");
  const tableGeom = geomOf((t) => t.kind === "furniture" && layout.items[t.index].kind === "table");
  const over = scanAt(table.x, table.y, table.h + 0.8); // 0.8 m above the table top: well inside the 1.0 m reach
  ok(over.every((d) => Math.abs(d - MAXD) < 1e-6), `105 rays 0.8 m above a table all see only the floor (smallest ${Math.min(...over).toFixed(3)} m)`);
  // MuJoCo's own copy of the furniture is see-through (alpha 0), and rays skip see-through geoms. That is a second
  // layer. The guarantee that matters is the geom group, so make the table opaque and test again.
  const alpha = m.geom_rgba[4 * tableGeom + 3];
  m.geom_rgba[4 * tableGeom + 3] = 1;
  const overOpaque = scanAt(table.x, table.y, table.h + 0.8);
  ok(overOpaque.every((d) => Math.abs(d - MAXD) < 1e-6), `same with the table made opaque: the group alone hides it (smallest ${Math.min(...overOpaque).toFixed(3)} m)`);
  m.geom_group[tableGeom] = 3;
  const overCtl = scanAt(table.x, table.y, table.h + 0.8);
  m.geom_group[tableGeom] = 0;
  m.geom_rgba[4 * tableGeom + 3] = alpha;
  ok(Math.min(...overCtl) < 0.85, `control: opaque table put in the scan's group: the rays do hit it (smallest ${Math.min(...overCtl).toFixed(2)} m)`);

  const person = crowd.people[0];
  const px = layout.start.x, py = layout.start.y;
  person.x = px + 0.3; person.y = py;
  const personGeom = geomOf((t) => t.kind === "person" && t.index === 0);
  const above = scanAt(px, py, 2.0); // the person is 1.64 m tall, so 0.36 m below the robot
  ok(above.every((d) => Math.abs(d - MAXD) < 1e-6), `105 rays above a person all see only the floor (smallest ${Math.min(...above).toFixed(3)} m)`);
  m.geom_group[personGeom] = 3;
  const aboveCtl = scanAt(px, py, 2.0);
  m.geom_group[personGeom] = 0;
  ok(Math.min(...aboveCtl) < 0.5, `control: with the person put in the scan's group the rays do hit them (smallest ${Math.min(...aboveCtl).toFixed(2)} m)`);
  rb.body.dispose();
}

console.log(`5. the humanoid walks to the goal among furniture, no people (${NAV} seeds x 3 rooms)`);
{
  let runs = 0, arrived = 0, fell = 0, timeout = 0, touched = 0;
  for (const s of ["a 6 by 8 m room with 2 tables, 5 chairs and no people", "a 4 by 4 m room with 2 tables, 4 chairs, 1 sofa and 1 shelf", "a 3 by 10 m room with 2 tables, 4 chairs and 2 boxes"]) {
    const rs = parseRoomSentence(s).spec;
    for (let seed = 1; seed <= NAV; seed++) {
      const sim = await RoomSim.create({ baseXml: xml, spec, infer, layout: buildLayout(rs, seed), nPeople: 0, seed });
      while (sim.outcome === "running") await sim.step();
      runs++; if (sim.outcome === "arrived") arrived++; else if (sim.outcome === "fell") fell++; else timeout++;
      if (sim.monitor.collisions.length) touched++;
      sim.dispose();
    }
  }
  console.log(`      ${runs} runs: ${arrived} reached the goal, ${fell} fell, ${timeout} timed out, ${touched} touched furniture or a wall`);
  ok(arrived === runs && touched === 0, "every run reached the goal without touching anything (this is a measurement; if it fails, tell the person)");
}

console.log("6. both policies, same seeds");
{
  const rs = parseRoomSentence(SENTENCE).spec;
  // (a) people ignore the robot: the same seed gives the same walk whichever policy drives
  for (const seed of [3, 11]) {
    const walk = async (policy) => {
      const sim = await RoomSim.create({ baseXml: xml, spec, infer, layout: buildLayout(rs, seed), nPeople: 4, seed, policy, draw: false });
      for (let i = 0; i < 400 && sim.outcome === "running"; i++) await sim.step(); // 8 s
      const out = sim.crowd.people.map((p) => [p.x, p.y]); sim.dispose(); return out;
    };
    const a = await walk("naive"); const b = await walk("careful");
    ok(JSON.stringify(a) === JSON.stringify(b), `seed ${seed}: people are in exactly the same places after 8 s with NAIVE and CAREFUL`);
  }
  // (a2) with nobody in the room CAREFUL has nothing to react to, so it must behave exactly like NAIVE
  {
    const empty = parseRoomSentence("a 6 by 8 m room with 2 tables and 5 chairs").spec;
    let same = 0;
    for (const seed of [1, 2]) {
      const go = async (policy) => { const sim = await RoomSim.create({ baseXml: xml, spec, infer, layout: buildLayout(empty, seed), nPeople: 0, seed, policy, draw: false }); while (sim.outcome === "running") await sim.step(); const r = JSON.stringify([sim.outcome, sim.endedAt, sim.monitor.collisions.length]); sim.dispose(); return r; };
      if ((await go("naive")) === (await go("careful"))) same++;
    }
    ok(same === 2, "with no people, CAREFUL and NAIVE give identical runs");
  }
  // (b) CAREFUL's rule, on made-up positions
  const pose = { x: 0, y: 0, yaw: 0 };
  ok(carefulLimit(pose, [{ x: 3.5, y: 0 }]).limit === 1 && carefulLimit(pose, [{ x: 3.5, y: 0 }]).person === -1, "a person 3.5 m ahead is ignored");
  ok(Math.abs(carefulLimit(pose, [{ x: 2.1, y: 0 }]).limit - 0.5) < 1e-9, "a person 2.1 m ahead halves the speed (midway between 3.0 and 1.2 m)");
  ok(carefulLimit(pose, [{ x: 1.0, y: 0 }]).limit === 0, "a person 1.0 m ahead means stop");
  ok(carefulLimit(pose, [{ x: -1.5, y: 0 }]).person === -1, "a person behind is ignored");
  ok(carefulLimit(pose, [{ x: 0.2, y: 1.5 }]).person === -1, "a person almost beside it (above 75 degrees) is ignored");
  ok(CAREFUL.range === 3 && CAREFUL.stop === 1.2, "CAREFUL's numbers are still the ones fixed before the batch (3.0 m, 1.2 m)");
  // (c) a person touching the robot is always a collision, never a "near-miss" with gap 0
  let nm = 0, zero = 0;
  for (const policy of ["naive", "careful"]) for (const seed of [2, 9, 19]) {
    const sim = await RoomSim.create({ baseXml: xml, spec, infer, layout: buildLayout(rs, seed), nPeople: 4, seed, policy, draw: false });
    while (sim.outcome === "running") await sim.step();
    for (const n of sim.monitor.nearMisses) { nm++; if (n.gap < 0.005) zero++; }
    sim.dispose();
  }
  ok(zero === 0, `no near-miss has a zero gap (${nm} near-misses checked)`);
}

console.log("7. memory stays flat from run to run (the contact-list leak is guarded)");
{
  // PolicyRunner.decide() and FallDetector.check() leak a copy of the contact list per call unless RoomBody.guard frees it
  // (about 78 KB a decision, which ran a 40-run batch out of the browser's 2 GB). Without the guard these 8 short runs
  // would grow the process by about 300 MB.
  const rs = parseRoomSentence(SENTENCE).spec;
  const run = async (seed) => { const sim = await RoomSim.create({ baseXml: xml, spec, infer, layout: buildLayout(rs, seed), nPeople: 4, seed, policy: "careful", draw: false }); for (let i = 0; i < 500 && sim.outcome === "running"; i++) await sim.step(); sim.dispose(); };
  await run(1); await run(2); // warm up
  const before = process.memoryUsage().rss;
  for (let seed = 3; seed < 11; seed++) await run(seed);
  const grew = (process.memoryUsage().rss - before) / 1e6;
  ok(grew < 120, `8 more runs grew the process by ${grew.toFixed(0)} MB (limit 120 MB)`);
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
