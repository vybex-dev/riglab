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
import { parseRoomSentence, describeSpec, specFromAnswer } from "../src/roomSpec.ts";
import { buildLayout, checkLayout, obstacles } from "../src/roomLayout.ts";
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

console.log("8. second floor: sentence, layout rules, people (stairs and ramp)");
{
  const FL = [
    "a 6 by 8 m room with a second floor 0.6 m up reached by stairs, 2 tables, 3 chairs and 4 people",
    "a 6 by 8 m room with a second floor 0.6 m up reached by a ramp, 2 tables, 3 chairs and 4 people",
    "a 6 by 11 m room with a second floor 0.9 m up reached by stairs, 4 tables, 6 chairs, 2 sofas, 2 shelves",
    "a 5 by 9 m room with a second floor 0.96 m up reached by a ramp",
    "a 3 by 12 m room with a second floor 0.5 m up reached by a ramp, 2 tables",
  ];
  const a = parseRoomSentence(FL[1]).spec;
  ok(a.floor && a.floor.link === "ramp" && a.floor.height_m === 0.6, `the reader finds the second floor, its height and the ramp ("${describeSpec(a).slice(0, 60)}...")`);
  ok(parseRoomSentence("a 6 by 8 m room with 2 tables and no second floor").spec.floor === null, '"no second floor" gives a single floor');
  ok(parseRoomSentence("a 6 by 8 m room with a second floor 3 m up and stairs").spec.floor.height_m === 0.96, "a floor higher than the robot can climb is clamped to 0.96 m");
  const fromAi = specFromAnswer({ room_width_m: 6, room_depth_m: 8, second_floor: true, floor_height_m: 0.5, link: "stairs", people: 2 }).spec;
  ok(fromAi.floor && fromAi.floor.link === "stairs" && fromAi.floor.height_m === 0.5, "the AI's answer fields become a second floor");
  const tooShort = buildLayout(parseRoomSentence("a 6 by 8 m room with a second floor 0.9 m up reached by stairs").spec, 1);
  ok(tooShort.floors && tooShort.floors.height < 0.9 && tooShort.notes.some((n) => n.includes("lowered")), `a floor too tall for the room is lowered to fit, and the notes say so (${tooShort.floors ? tooShort.floors.height + " m" : "none"})`);
  const tiny = buildLayout(parseRoomSentence("a 3 by 4 m room with a second floor and stairs").spec, 1);
  ok(tiny.floors === null && tiny.notes.some((n) => n.includes("too short")), "a room too short for any second floor is built without one, and says so");
  let bad = 0, total = 0;
  for (const sentence of FL) for (let seed = 1; seed <= 100; seed++) { total++; const b = checkLayout(buildLayout(parseRoomSentence(sentence).spec, seed)); if (b.length) { bad++; console.log("     ", sentence.slice(0, 50), seed, b.slice(0, 2)); } }
  ok(bad === 0, `no layout rule broken in ${total} two-floor layouts (overlaps, walls, start, goal, landing, a free path on each floor)`);
  let inside = 0, overlap = 0, off = 0;
  const rs = parseRoomSentence("a 6 by 10 m room with a second floor 0.6 m up reached by stairs, 2 tables, 4 chairs and 6 people").spec;
  for (let seed = 1; seed <= 10; seed++) {
    const l = buildLayout(rs, seed); const c = new Crowd(l, rs.people, seed);
    for (let k = 0; k < 6000; k++) {
      c.step(0.02);
      for (const p of c.people) { for (const r of obstacles(l, p.floor)) if (distToRect(p.x, p.y, r) < PERSON_RADIUS - 1e-3) inside++; if (p.floor === 1 && p.x < l.floors.x2 + PERSON_RADIUS - 1e-3) off++; }
      for (let i = 0; i < c.people.length; i++) for (let j = i + 1; j < c.people.length; j++) if (c.people[i].floor === c.people[j].floor && Math.hypot(c.people[i].x - c.people[j].x, c.people[i].y - c.people[j].y) < 2 * PERSON_RADIUS - 1e-3) overlap++;
    }
  }
  ok(inside === 0 && overlap === 0 && off === 0, `people on both floors: in furniture, stairs or platform ${inside}, overlapping ${overlap}, off their floor ${off}`);
}

console.log("9. second floor: the scan sees the terrain, but not furniture or people on it");
{
  const rs = parseRoomSentence("a 6 by 10 m room with a second floor 0.6 m up reached by stairs, 2 tables, 2 chairs and 2 people").spec;
  const layout = buildLayout(rs, 2);
  const crowd = new Crowd(layout, 2, 2);
  const rb = await buildRoomBody(xml, layout, crowd.people.length);
  const runner = new PolicyRunner(rb.body.mujoco, rb.body.model, rb.body.data, spec, infer);
  const m = rb.body.model; const H = layout.floors.height; const MAXD = spec.ground_samples.max_distance_m;
  const scanAt = (x, y, z) => { rb.body.data.qpos[0] = x; rb.body.data.qpos[1] = y; rb.body.data.qpos[2] = z; rb.body.data.qpos[3] = 1; rb.body.data.qpos[4] = 0; rb.body.data.qpos[5] = 0; rb.body.data.qpos[6] = 0; /* facing +x, along the stairs */ writePeople(rb, crowd); rb.body.mujoco.mj_forward(m, rb.body.data); runner.buildObservation(); return runner.lastScan(); };
  runner.reset(); placeRobot(rb, layout);
  const free = { x: layout.goal.x, y: layout.goal.y };
  const onFloor2 = scanAt(free.x, free.y, H + 0.5);
  ok(Math.max(...onFloor2.map((d) => Math.abs(d - 0.5))) < 1e-3, `held 0.5 m above the second floor, all 105 rays see its surface (the stairs and platform are terrain: ${Math.min(...onFloor2).toFixed(3)} to ${Math.max(...onFloor2).toFixed(3)} m)`);
  const s0 = layout.floors.steps ? layout.floors : null;
  if (s0) { const overSteps = scanAt((layout.floors.xs + layout.floors.x2) / 2, layout.floors.yc, H / 2 + 0.6); /* 0.6 m above the middle of the stairs: inside the 1.0 m reach */ ok(Math.max(...overSteps) - Math.min(...overSteps) > 0.1, `over the stairs the scan sees the steps (readings spread over ${(Math.max(...overSteps) - Math.min(...overSteps)).toFixed(2)} m)`); }
  const table = layout.items.find((i) => i.floor === 1 && i.kind === "table") ?? layout.items.find((i) => i.floor === 1);
  if (table) {
    const tg = [...rb.targets.entries()].find(([, t]) => t.kind === "furniture" && layout.items[t.index] === table)[0];
    const z = H + table.h + 0.2; // 0.2 m above its top: the table would be at 0.2 m, the floor at 0.2 + table height below
    const floorOnly = scanAt(table.x, table.y, z);
    m.geom_rgba[4 * tg + 3] = 1;
    const opaque = scanAt(table.x, table.y, z);
    m.geom_group[tg] = 3; const ctl = scanAt(table.x, table.y, z); m.geom_group[tg] = 0; m.geom_rgba[4 * tg + 3] = 0;
    ok(Math.min(...floorOnly) > 0.5 && Math.min(...opaque) > 0.5, `above a table on the second floor the scan sees the floor, not the table (smallest ${Math.min(...floorOnly).toFixed(2)} m)`);
    ok(Math.min(...ctl) < 0.3, `control: with that table put in the scan's group the rays do hit it (smallest ${Math.min(...ctl).toFixed(2)} m)`);
  } else console.log("  (no table landed on the second floor in this layout; skipped)");
  const up = crowd.people.findIndex((p) => p.floor === 1);
  if (up >= 0) {
    crowd.people[up].x = free.x; crowd.people[up].y = free.y;
    const pg = [...rb.targets.entries()].find(([, t]) => t.kind === "person" && t.index === up)[0];
    const above = scanAt(free.x, free.y, H + 2.0);
    m.geom_group[pg] = 3; const ctl = scanAt(free.x, free.y, H + 2.0); m.geom_group[pg] = 0;
    ok(Math.min(...above) > 0.9 && Math.min(...ctl) < 0.5, `a person on the second floor is invisible to the scan (${Math.min(...above).toFixed(2)} m), and visible when put in its group on purpose (${Math.min(...ctl).toFixed(2)} m)`);
  }
  rb.body.dispose();
}

console.log(`10. the humanoid climbs and walks to the goal on the second floor, no people (${NAV} seeds each)`);
{
  for (const sentence of ["a 6 by 8 m room with a second floor 0.6 m up reached by stairs, 2 tables and 3 chairs", "a 6 by 8 m room with a second floor 0.5 m up reached by a ramp, 2 tables and 3 chairs", "a 6 by 11 m room with a second floor 0.9 m up reached by stairs, 4 tables, 6 chairs, 2 sofas and 2 shelves"]) {
    const rs = parseRoomSentence(sentence).spec;
    let arrived = 0, fell = 0, timeout = 0, touched = 0, up = 0;
    for (let seed = 1; seed <= NAV; seed++) {
      const sim = await RoomSim.create({ baseXml: xml, spec, infer, layout: buildLayout(rs, seed), nPeople: 0, seed, draw: false });
      while (sim.outcome === "running") await sim.step();
      if (sim.outcome === "arrived") arrived++; else if (sim.outcome === "fell") fell++; else timeout++;
      if (sim.reachedUpper) up++; if (sim.monitor.collisions.length) touched++;
      sim.dispose();
    }
    console.log(`      ${sentence.slice(0, 66)}: ${arrived}/${NAV} reached the goal, ${up} got up, ${fell} fell, ${timeout} timed out, ${touched} touched something`);
    ok(arrived === NAV && touched === 0, "every run reached the goal on the second floor without touching anything (a measurement: if it fails, tell the person)");
  }
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
