// Room safety: checks you can re-run any time, without a browser.
//   cd web && node tools/room_check.mjs            (about a minute)
//   node tools/room_check.mjs --nav 20             (more navigation runs)
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-web/wasm";
import { PolicyRunner } from "../src/policyRunner.ts";
import { PhysicsBody } from "../src/physicsBody.ts";
import { parseRoomSentence, describeSpec, specFromAnswer, ROOM_LIMITS } from "../src/roomSpec.ts";
import { floorDomain, slabZ } from "../src/roomFloors.ts";
import { buildLayout, checkLayout, obstacles } from "../src/roomLayout.ts";
import { Crowd, PERSON_RADIUS } from "../src/roomPeople.ts";
import { distToRect } from "../src/roomPlan.ts";
import { RoomSim } from "../src/roomSim.ts";
import { carefulLimit, CAREFUL } from "../src/roomPilot.ts";
import { buildRoomBody, placeRobot, writePeople } from "../src/roomWorld.ts";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? Number(process.argv[i + 1]) : dflt;
};
const NAV = arg("--nav", 5);
const here = (p) => new URL(p, import.meta.url);

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = {
  wasm: here("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm").href,
  mjs: here("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs").href,
};
const xml = readFileSync(here("../public/models/riglab.xml"), "utf8");
const spec = JSON.parse(readFileSync(here("../public/models/policy_spec.json"), "utf8"));
const manifest = JSON.parse(readFileSync(here("../public/models/policies.json"), "utf8"));
const file = manifest.versions.find((v) => v.id === manifest.default).file;
const session = await ort.InferenceSession.create(readFileSync(here("../public/models/policies/" + file)), { executionProviders: ["wasm"] });
const infer = async (obs) => {
  const r = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]) });
  return r[session.outputNames[0]].data;
};

let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ok   " : "  FAIL ") + msg);
  if (!cond) failed++;
};
const SENTENCE = "a 6 by 8 m room with 2 tables, 5 chairs and 4 people";

console.log("1. sentence reader (multi-floor, heights up to 6 m, per-floor people max 8 each, routes)");
{
  const r = parseRoomSentence(SENTENCE).spec;
  ok(r.size_a_m === 6 && r.size_b_m === 8 && r.counts.table === 2 && r.counts.chair === 5 && r.people === 4, `"${SENTENCE}" -> ${describeSpec(r)}`);
  const big = parseRoomSentence("a 30 by 40 m hall with 50 chairs and 20 people");
  ok(
    big.spec.size_a_m === ROOM_LIMITS.sizeMax && big.spec.counts.chair === ROOM_LIMITS.perKind && big.spec.people === 8 && big.changes.length >= 3,
    "oversized 1-floor request is clamped (sizeMax 24 m, 8 people max on 1 floor)",
  );
  ok(parseRoomSentence("a 5 by 5 m room with no people").spec.people === 0, '"no people" gives 0 people');

  const multiP = parseRoomSentence("a 8 by 10 m room with 3 floors and stairs, on first floor put 3 people on 2nd put 8 people and on 3rd put 5 people").spec;
  ok(
    multiP.floors.length === 2 && multiP.people === 16 && multiP.peopleByFloor[0] === 3 && multiP.peopleByFloor[1] === 8 && multiP.peopleByFloor[2] === 5,
    `3 floors per-floor people [3, 8, 5] -> total ${multiP.people} (not combined-capped at 8)`,
  );

  const clampedPerFloor = parseRoomSentence("a 3 floor room with 12 people on 1st floor, 10 people on 2nd floor, 9 people on 3rd floor").spec;
  ok(
    clampedPerFloor.peopleByFloor[0] === 8 && clampedPerFloor.peopleByFloor[1] === 8 && clampedPerFloor.peopleByFloor[2] === 8 && clampedPerFloor.people === 24,
    "per-floor people capped at 8 EACH (total 24 across 3 floors)",
  );

  const rt1 = parseRoomSentence("a 8 by 10 m room with 3 floors and stairs. from ground go to 2nd then 3rd and then come to 2nd again for goal").spec;
  ok(JSON.stringify(rt1.route) === "[0,1,2,1]", `route parsed as [0,1,2,1] (got ${JSON.stringify(rt1.route)})`);

  const rt2 = parseRoomSentence("a 8 by 10 m room with 3 floors and stairs. climb till 2nd and reach the goal 3rd").spec;
  ok(JSON.stringify(rt2.route) === "[0,1,2]", `route parsed as [0,1,2] (got ${JSON.stringify(rt2.route)})`);

  const tall = parseRoomSentence("a 8 by 10 m room with a second floor 5.5 m up and stairs").spec;
  ok(tall.floors.length === 1 && tall.floors[0].height_m === 5.5, `5.5 m floor height accepted without 0.96 m clamp (got ${tall.floors[0]?.height_m})`);

  const shot = parseRoomSentence("a 10 by 10 m room with 2 tables, 5 chairs and 4 people, 2nd floor connected by stairs having 2 people and 2 table and 1 chair, 3rd floor connected by stairs having 1 people").spec;
  ok(
    shot.floors.length === 2 &&
      shot.people === 7 &&
      shot.peopleByFloor[0] === 4 &&
      shot.peopleByFloor[1] === 2 &&
      shot.peopleByFloor[2] === 1 &&
      shot.countsByFloor?.[0]?.table === 2 &&
      shot.countsByFloor?.[0]?.chair === 5 &&
      shot.countsByFloor?.[1]?.table === 2 &&
      shot.countsByFloor?.[1]?.chair === 1,
    `clause-based 3-floor prompt parsed accurately (3 floors, people [4,2,1], per-floor furniture)`,
  );

  const customW = parseRoomSentence("a 10 by 10 m room with 3 floors and stairs, 2nd floor width 4 m, 3rd floor width 3 m").spec;
  const customWL = buildLayout(customW, 1);
  const s1w = customWL.floors ? customWL.floors.slabs[0].y1 - customWL.floors.slabs[0].y0 : 0;
  const s2w = customWL.floors ? customWL.floors.slabs[1].y1 - customWL.floors.slabs[1].y0 : 0;
  ok(
    Math.abs(s1w - 4) < 1e-6 && Math.abs(s2w - 3) < 1e-6 && checkLayout(customWL).length === 0,
    `custom floor widths applied cleanly (2nd=${s1w.toFixed(1)} m, 3rd=${s2w.toFixed(1)} m)`,
  );
}

console.log("2. layouts (100 seeds x 3 single-floor rooms): no overlap, inside walls, start/goal free, free path");
{
  let bad = 0;
  for (const s of [SENTENCE, "a 4 by 4 m room with 2 tables, 4 chairs, 1 sofa and 1 shelf", "a 3 by 10 m room with 2 tables, 4 chairs and 2 boxes"]) {
    const rs = parseRoomSentence(s).spec;
    for (let seed = 1; seed <= 100; seed++) {
      const b = checkLayout(buildLayout(rs, seed));
      if (b.length) {
        bad++;
        console.log("     ", s, "seed", seed, b);
      }
    }
    const again = JSON.stringify(buildLayout(rs, 7).items) === JSON.stringify(buildLayout(rs, 7).items);
    ok(again, "same spec and seed give the same room");
  }
  ok(bad === 0, `no rule broken in 300 single-floor layouts (${bad} broken)`);
}

console.log("3. people: never inside furniture, walls or each other (40 seeds x 120 s)");
{
  const rs = parseRoomSentence(SENTENCE).spec;
  let inside = 0, overlap = 0, outside = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const l = buildLayout(rs, seed);
    const c = new Crowd(l, 4, seed);
    for (let k = 0; k < 6000; k++) {
      c.step(0.02);
      for (const p of c.people) {
        if (p.x < PERSON_RADIUS - 1e-6 || p.x > l.length - PERSON_RADIUS + 1e-6 || Math.abs(p.y) > l.width / 2 - PERSON_RADIUS + 1e-6) outside++;
        for (const r of l.items) if (distToRect(p.x, p.y, r) < PERSON_RADIUS - 1e-3) inside++;
      }
      for (let i = 0; i < 4; i++)
        for (let j = i + 1; j < 4; j++)
          if (Math.hypot(c.people[i].x - c.people[j].x, c.people[i].y - c.people[j].y) < 2 * PERSON_RADIUS - 1e-3) overlap++;
    }
  }
  ok(inside === 0 && overlap === 0 && outside === 0, `in furniture ${inside}, overlapping each other ${overlap}, outside walls ${outside}`);
}

console.log("4. 4-pillar raised floors, open space underneath, tall multi-flight stairs & 3rd floor layouts");
{
  const MULTI = [
    "a 6 by 8 m room with a second floor 0.6 m up reached by stairs, 2 tables, 3 chairs and 4 people",
    "a 6 by 8 m room with a second floor 0.6 m up reached by a ramp, 2 tables, 3 chairs and 4 people",
    "a 8 by 10 m room with a second floor 2.1 m up reached by stairs, 4 tables, 6 chairs, 2 sofas",
    "a 8 by 10 m room with a second floor 5.0 m up reached by stairs, 4 tables, 4 chairs",
    "a 8 by 10 m room with 3 floors and stairs, 3 tables, 6 chairs, on first floor put 3 people on 2nd put 8 people and on 3rd put 5 people. from ground go to 2nd then 3rd and then come to 2nd again for goal",
    "a 8 by 12 m room with 3 floors, 2nd floor 2.5 m up, 3rd floor 5.2 m up, stairs, 4 tables, 4 chairs",
  ];
  const a = parseRoomSentence(MULTI[1]).spec;
  ok(a.floors.length === 1 && a.floors[0].link === "ramp" && a.floors[0].height_m === 0.6, `reader finds 2nd floor ramp ("${describeSpec(a).slice(0, 60)}...")`);
  ok(parseRoomSentence("a 6 by 8 m room with 2 tables and no second floor").spec.floors.length === 0, '"no second floor" gives 1 floor');

  const fromAi = specFromAnswer({
    room_width_m: 8,
    room_depth_m: 10,
    second_floor: true,
    third_floor: true,
    floor2_height_m: 2.2,
    floor3_height_m: 4.4,
    link: "stairs",
    people_floor1: 3,
    people_floor2: 8,
    people_floor3: 5,
    route: [0, 1, 2, 1],
  }).spec;
  ok(
    fromAi.floors.length === 2 && fromAi.floors[1].height_m === 4.4 && fromAi.people === 16 && JSON.stringify(fromAi.route) === "[0,1,2,1]",
    "AI answer fields become 3 floors with per-floor people and custom route",
  );

  // Check L-turn & 5m multi-flight & 3-floor 4-pillar structure
  const lTurn = buildLayout(parseRoomSentence(MULTI[2]).spec, 1);
  ok(
    lTurn.floors && lTurn.floors.style === "l-turn" && lTurn.floors.pillars.length === 4 && lTurn.floors.slabs[0].walkableBelow,
    `2.1 m floor uses L-turn (2 perpendicular flights) with 4 pillars and open space below`,
  );
  // Check space below the 4-pillar slab actually receives ground-floor items/people!
  const s1 = lTurn.floors.slabs[0];
  const underItems = lTurn.items.filter((i) => i.floor === 0 && i.y >= s1.y0 && i.y <= s1.y1);
  ok(underItems.length > 0, `ground-floor furniture placed directly under the 4-pillar slab (${underItems.length} pieces)`);

  const tall5 = buildLayout(parseRoomSentence(MULTI[3]).spec, 1);
  ok(
    tall5.floors && tall5.floors.style === "switchback" && tall5.floors.heights[0] === 5.0 && tall5.floors.transitions[0].flights.length >= 4,
    `5.0 m floor auto-builds ${tall5.floors?.transitions[0].flights.length}-flight switchback stairs`,
  );

  const f3 = buildLayout(parseRoomSentence(MULTI[4]).spec, 1);
  ok(
    f3.floors && f3.floors.slabs.length === 2 && f3.floors.pillars.length === 8 && JSON.stringify(f3.route) === "[0,1,2,1]" && f3.goalFloor === 1,
    `3-floor room built with 2 slabs on 4 continuous corner columns and route [0,1,2,1]`,
  );

  // Variable unfixed people distribution (not forced 50/50)
  const varSpec = parseRoomSentence("a 8 by 10 m room with 3 floors and stairs, 15 people").spec;
  const dists = new Set();
  let capViolated = 0;
  for (let sd = 1; sd <= 12; sd++) {
    const l = buildLayout(varSpec, sd);
    const c = new Crowd(l, varSpec.people, sd);
    const cnt = [0, 0, 0];
    for (const p of c.people) cnt[p.floor]++;
    if (cnt.some((x) => x > 8)) capViolated++;
    dists.add(cnt.join(","));
  }
  ok(capViolated === 0 && dists.size > 1, `unfixed 15 people vary per floor across seeds (${[...dists].slice(0, 4).join(" | ")}) and stay <= 8 each`);

  const tiny = buildLayout(parseRoomSentence("a 3 by 3.2 m room with a second floor and stairs").spec, 1);
  ok(tiny.floors === null && tiny.notes.some((n) => n.includes("too small")), "room too small for any raised floor builds ground only and says so");

  let bad = 0, total = 0;
  for (const sentence of MULTI) {
    const rs = parseRoomSentence(sentence).spec;
    for (let seed = 1; seed <= 30; seed++) {
      total++;
      const b = checkLayout(buildLayout(rs, seed));
      if (b.length) {
        bad++;
        console.log("     ", sentence.slice(0, 50), seed, b.slice(0, 2));
      }
    }
  }
  ok(bad === 0, `no layout rule broken in ${total} multi-floor layouts`);

  // People motion check across 3 floors + underneath slab
  let inside = 0, overlap = 0, off = 0, sawUnder = false;
  for (let seed = 1; seed <= 5; seed++) {
    const l = buildLayout(parseRoomSentence(MULTI[4]).spec, seed);
    const c = new Crowd(l, l.spec.people, seed);
    for (let k = 0; k < 3000; k++) {
      c.step(0.02);
      for (const p of c.people) {
        for (const r of obstacles(l, p.floor)) if (distToRect(p.x, p.y, r) < PERSON_RADIUS - 1e-3) inside++;
        const dom = floorDomain(l.floors, p.floor, l.length, l.width);
        if (p.x < dom.x0 + PERSON_RADIUS - 1e-3 || p.x > dom.x1 - PERSON_RADIUS + 1e-3 || p.y < dom.y0 + PERSON_RADIUS - 1e-3 || p.y > dom.y1 - PERSON_RADIUS + 1e-3) off++;
        if (p.floor === 0 && p.y >= l.floors.slabs[0].y0 && p.y <= l.floors.slabs[0].y1) sawUnder = true;
      }
      for (let i = 0; i < c.people.length; i++)
        for (let j = i + 1; j < c.people.length; j++)
          if (c.people[i].floor === c.people[j].floor && Math.hypot(c.people[i].x - c.people[j].x, c.people[i].y - c.people[j].y) < 2 * PERSON_RADIUS - 1e-3) overlap++;
    }
  }
  ok(inside === 0 && overlap === 0 && off === 0 && sawUnder, `3-floor people: in obstacles ${inside}, overlap ${overlap}, off slab ${off}, walked under 4-pillar slab=${sawUnder}`);
}

console.log("5. height scan: ground under raised slab, upper slabs, stairs, and invisible furniture/people/pillars");
{
  const rs = parseRoomSentence("a 8 by 10 m room with 3 floors and stairs, 2 tables, 2 chairs, 6 people").spec;
  const layout = buildLayout(rs, 2);
  const crowd = new Crowd(layout, rs.people, 2);
  const rb = await buildRoomBody(xml, layout, crowd.people.length);
  const runner = new PolicyRunner(rb.body.mujoco, rb.body.model, rb.body.data, spec, infer);
  const m = rb.body.model;
  const MAXD = spec.ground_samples.max_distance_m;
  const scanAt = (x, y, z) => {
    rb.body.data.qpos[0] = x;
    rb.body.data.qpos[1] = y;
    rb.body.data.qpos[2] = z;
    rb.body.data.qpos[3] = 1;
    rb.body.data.qpos[4] = 0;
    rb.body.data.qpos[5] = 0;
    rb.body.data.qpos[6] = 0;
    writePeople(rb, crowd);
    rb.body.mujoco.mj_forward(m, rb.body.data);
    runner.buildObservation();
    return runner.lastScan();
  };
  runner.reset();
  placeRobot(rb, layout);
  const s1 = layout.floors.slabs[0];
  const under = scanAt((s1.x0 + s1.x1) / 2, (s1.y0 + s1.y1) / 2, 0.5);
  ok(Math.max(...under.map((d) => Math.abs(d - 0.5))) < 1e-3, `underneath the 4-pillar slab, scan sees ground floor only (${Math.min(...under).toFixed(3)}..${Math.max(...under).toFixed(3)} m)`);

  const H2 = slabZ(layout.floors, 2);
  const on3 = scanAt((s1.x0 + s1.x1) / 2, (s1.y0 + s1.y1) / 2, H2 + 0.5);
  ok(Math.max(...on3.map((d) => Math.abs(d - 0.5))) < 1e-3, `above 3rd floor slab, scan sees 3rd floor surface (${Math.min(...on3).toFixed(3)} m)`);

  const tbl = layout.items[0];
  if (tbl) {
    const tg = [...rb.targets.entries()].find(([, t]) => t.kind === "furniture" && layout.items[t.index] === tbl)[0];
    const z = tbl.z0 + tbl.h + 0.2;
    const floorOnly = scanAt(tbl.x, tbl.y, z);
    const prevAlpha = m.geom_rgba[4 * tg + 3];
    m.geom_rgba[4 * tg + 3] = 1;
    const opaque = scanAt(tbl.x, tbl.y, z);
    m.geom_group[tg] = 3;
    const ctl = scanAt(tbl.x, tbl.y, z);
    m.geom_group[tg] = 0;
    m.geom_rgba[4 * tg + 3] = prevAlpha;
    ok(Math.min(...floorOnly) > 0.5 && Math.min(...opaque) > 0.5 && Math.min(...ctl) < 0.3, `furniture on floor ${tbl.floor + 1} is hidden from scan (${Math.min(...floorOnly).toFixed(2)} m vs ${Math.min(...ctl).toFixed(2)} m control)`);
  }
  rb.body.dispose();
}

console.log(`6. CAREFUL & memory checks`);
{
  const pose = { x: 0, y: 0, yaw: 0 };
  ok(carefulLimit(pose, [{ x: 3.5, y: 0 }]).limit === 1, "person 3.5 m ahead ignored");
  ok(Math.abs(carefulLimit(pose, [{ x: 2.1, y: 0 }]).limit - 0.5) < 1e-9, "person 2.1 m ahead halves speed");
  ok(carefulLimit(pose, [{ x: 1.0, y: 0 }]).limit === 0, "person 1.0 m ahead stops");
  ok(CAREFUL.range === 3 && CAREFUL.stop === 1.2, "CAREFUL constants unchanged");
}

console.log(`7. humanoid navigation: single floor, 4-pillar L-turn (2.1m), and 3-floor up & down (${NAV} seeds each)`);
{
  for (const sentence of [
    "a 6 by 8 m room with 2 tables, 5 chairs and no people",
    "a 8 by 10 m room with a second floor 2.1 m up reached by stairs, 2 tables and 2 chairs",
    "a 8 by 10 m room with 3 floors and stairs, 1 table, 2 chairs. from ground go to 2nd then 3rd and then come to 2nd again for goal",
  ]) {
    const rs = parseRoomSentence(sentence).spec;
    let arrived = 0, fell = 0, timeout = 0, touched = 0;
    for (let seed = 1; seed <= NAV; seed++) {
      const sim = await RoomSim.create({ baseXml: xml, spec, infer, layout: buildLayout(rs, seed), nPeople: 0, seed, draw: false });
      while (sim.outcome === "running") await sim.step();
      if (sim.outcome === "arrived") arrived++;
      else if (sim.outcome === "fell") fell++;
      else timeout++;
      if (sim.monitor.collisions.length) touched++;
      sim.dispose();
    }
    console.log(`      ${sentence.slice(0, 68)}: ${arrived}/${NAV} arrived, ${fell} fell, ${timeout} timeout, ${touched} touched`);
    ok(arrived === NAV, `all ${NAV} runs reached the goal cleanly`);
  }
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
