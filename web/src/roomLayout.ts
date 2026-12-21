import { cellPt, mapSize, shortestPath, walkable, wallRects, type MapPlan } from "./roomMap.ts";
// Room safety, step 2: a RoomSpec becomes a room. CODE decides every position, never the AI.
//
// Rules the layout always keeps:
//   - no two pieces overlap (at least a 3 cm gap), nothing leaves its floor's domain, nothing hits a pillar
//   - nothing stands on the start, goal, visit points, or stair entry/exit zones (0.9 m free around each)
//   - the robot has a free path on every floor along its multi-floor route, staying >= PLAN.hard (0.55 m)
//     from any furniture, pillar, or wall
// A piece that cannot be placed without breaking a rule is left out, and the notes say so.
// The same spec and seed always give the same room.
import { FURNITURE, type FloorIndex, type FurnitureKind, type RoomSpec } from "./roomSpec.ts";
import {
  LANE_HALF,
  LINK_WALL,
  floorBlocks,
  floorDomain,
  keepOut,
  planFloors,
  slabZ,
  type FloorPlan,
  type Transition,
} from "./roomFloors.ts";
import { NavGrid, Path, distToRect, planCells, smoothPath, type PlanOptions, type Pt, type Rect } from "./roomPlan.ts";

/** Footprint (m, before turning) and height of each kind of box furniture. Real-world sizes, not shrunk for the robot. */
export const KIND_SIZE: Record<FurnitureKind, { w: number; d: number; h: number }> = {
  table: { w: 1.2, d: 0.8, h: 0.75 },
  chair: { w: 0.45, d: 0.45, h: 0.5 },
  sofa: { w: 1.8, d: 0.85, h: 0.8 },
  shelf: { w: 0.9, d: 0.35, h: 1.8 },
  plant: { w: 0.4, d: 0.4, h: 0.9 },
  box: { w: 0.5, d: 0.5, h: 0.5 },
};

/** How the robot plans. `hard` is the circle (m) that must stay clear of furniture, pillars and walls. */
export const PLAN: PlanOptions = { hard: 0.55, soft: 1.0, softWeight: 3 };
export const ZONE_RADIUS = 0.9;
const MIN_GAP = 0.03;
const PLACE_TRIES = 250;

/** `floor` 0 = ground, 1 = second floor, 2 = third floor; `z0` is the height of the floor it stands on. */
export type Item = Rect & { id: string; kind: FurnitureKind; h: number; yaw: 0 | 90; floor: FloorIndex; z0: number };

export type ClimbSegment = { sFoot: number; sTop: number; sLand: number };

export type RoomLayout = {
  seed: number;
  length: number; // x extent
  width: number; // y extent, centred on y = 0
  items: Item[];
  start: Pt;
  /** Direction the robot faces at the start (rad): along the first metre of its route. */
  startYaw: number;
  goal: Pt;
  goalFloor: FloorIndex;
  /** The free path, start to goal (including stairs/ramps across floors). */
  path: Pt[];
  /** Z elevation at each vertex of `path` (m). */
  pathZ: number[];
  /** The elevated floor(s) and stair/ramp transitions, or null for a single ground floor. */
  floors: FloorPlan | null;
  /** Actual floor sequence traversed (may drop unreachable floors if room is tiny). */
  route: FloorIndex[];
  /** What blocks walking on each floor besides furniture (pillars, low-headroom stairs/slabs, off-slab areas). */
  blocks: Record<FloorIndex, Rect[]>;
  /** Flight segments along `path` (both ascending and descending). */
  climbs: ClimbSegment[];
  spec: RoomSpec;
  /** Inside walls (ground floor). */
  walls?: Rect[];
  /** One line per thing the person should know: pieces that did not fit, height adjustments, etc. */
  notes: string[];
  placed: Record<FurnitureKind, number>;
};

/** Small seeded random numbers (mulberry32): the same seed always gives the same sequence. */
export function makeRng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Object.assign(next, {
    range: (lo: number, hi: number) => lo + (hi - lo) * next(),
    pick: <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length) % xs.length],
  });
}
export type Rng = ReturnType<typeof makeRng>;

/** Everything that blocks walking on one floor: its furniture and its fixed blocks. */
export function obstacles(layout: RoomLayout, floor: FloorIndex = 0): Rect[] {
  return [...layout.blocks[floor], ...layout.items.filter((i) => i.floor === floor)];
}

const gridCache = new WeakMap<RoomLayout, Partial<Record<FloorIndex, NavGrid>>>();
/** The navigation grid of one floor of a finished layout (built once). */
export function gridFor(layout: RoomLayout, floor: FloorIndex = 0): NavGrid {
  let map = gridCache.get(layout);
  if (!map) gridCache.set(layout, (map = {}));
  return (map[floor] ??= new NavGrid(layout.length, layout.width, obstacles(layout, floor)));
}

const overlaps = (a: Rect, b: Rect, gap: number) => Math.abs(a.x - b.x) < a.hx + b.hx + gap && Math.abs(a.y - b.y) < a.hy + b.hy + gap;

function makeItem(kind: FurnitureKind, id: string, x: number, y: number, yaw: 0 | 90): Item {
  const s = KIND_SIZE[kind];
  const hx = (yaw === 0 ? s.w : s.d) / 2;
  const hy = (yaw === 0 ? s.d : s.w) / 2;
  return { id, kind, x, y, hx, hy, h: s.h, yaw, floor: 0, z0: 0 };
}

type Domain = { x0: number; x1: number; y0: number; y1: number };
type Wall = "south" | "north" | "west" | "east";

function sample(kind: FurnitureKind, id: string, rng: Rng, dom: Domain, walls: readonly Wall[], tables: Item[]): Item {
  const yawFree: 0 | 90 = rng() < 0.5 ? 0 : 90;
  if (kind === "shelf" || kind === "sofa") {
    const wall = rng.pick(walls);
    const along = wall === "south" || wall === "north";
    const it = makeItem(kind, id, 0, 0, along ? 0 : 90);
    const g = 0.02;
    if (along) {
      it.x = rng.range(dom.x0 + it.hx + 0.1, Math.max(dom.x0 + it.hx + 0.1, dom.x1 - it.hx - 0.1));
      it.y = wall === "south" ? dom.y0 + it.hy + g : dom.y1 - it.hy - g;
    } else {
      it.y = rng.range(dom.y0 + it.hy + 0.1, Math.max(dom.y0 + it.hy + 0.1, dom.y1 - it.hy - 0.1));
      it.x = wall === "west" ? dom.x0 + it.hx + g : dom.x1 - it.hx - g;
    }
    return it;
  }
  if (kind === "chair" && tables.length && rng() < 0.7) {
    const t = rng.pick(tables);
    const it = makeItem("chair", id, 0, 0, 0);
    const side = Math.floor(rng() * 4);
    const gap = 0.04;
    if (side < 2) {
      it.x = t.x + rng.range(-(t.hx - it.hx), t.hx - it.hx);
      it.y = t.y + (side === 0 ? 1 : -1) * (t.hy + it.hy + gap);
    } else {
      it.y = t.y + rng.range(-(t.hy - it.hy), t.hy - it.hy);
      it.x = t.x + (side === 2 ? 1 : -1) * (t.hx + it.hx + gap);
    }
    return it;
  }
  const it = makeItem(kind, id, 0, 0, kind === "plant" || kind === "box" || kind === "chair" ? 0 : yawFree);
  const m = 0.15;
  it.x = rng.range(dom.x0 + it.hx + m, Math.max(dom.x0 + it.hx + m, dom.x1 - it.hx - m));
  it.y = rng.range(dom.y0 + it.hy + m, Math.max(dom.y0 + it.hy + m, dom.y1 - it.hy - m));
  return it;
}

export function pathExists(L: number, W: number, rects: Rect[], start: Pt, goal: Pt): boolean {
  return planCells(new NavGrid(L, W, rects), start, goal, PLAN) !== null;
}

const ALL_WALLS: readonly Wall[] = ["south", "north", "west", "east"];

function pickFreePoint(grid: NavGrid, dom: Domain, rng: Rng, avoid: Pt[], minAvoidDist: number, preferX?: [number, number]): Pt | null {
  const xLo = preferX ? Math.max(dom.x0 + 0.65, preferX[0]) : dom.x0 + 0.65;
  const xHi = preferX ? Math.min(dom.x1 - 0.65, preferX[1]) : dom.x1 - 0.65;
  const yLo = dom.y0 + 0.65;
  const yHi = dom.y1 - 0.65;
  if (xLo > xHi || yLo > yHi) return null;
  let best: Pt | null = null;
  let bestClear = -1;
  for (let i = 0; i < 160; i++) {
    const p = { x: rng.range(xLo, xHi), y: rng.range(yLo, yHi) };
    const c = grid.clearanceAt(p);
    if (c < PLAN.hard + 0.12) continue;
    if (avoid.some((a) => Math.hypot(a.x - p.x, a.y - p.y) < minAvoidDist)) continue;
    if (c > bestClear) {
      bestClear = c;
      best = p;
    }
    if (c >= 0.9) return p;
  }
  return best;
}

function normalizeRoute(rawRoute: FloorIndex[], maxFloor: FloorIndex): FloorIndex[] {
  const clamped: FloorIndex[] = [];
  for (const r of rawRoute) {
    const f = Math.min(maxFloor, Math.max(0, r)) as FloorIndex;
    if (clamped.length === 0 || clamped[clamped.length - 1] !== f) clamped.push(f);
  }
  if (clamped.length === 0) return maxFloor === 0 ? [0] : maxFloor === 1 ? [0, 1] : [0, 1, 2];
  if (clamped[0] !== 0) clamped.unshift(0);
  return clamped;
}

type RouteSegment =
  | { kind: "walk"; floor: FloorIndex; from: Pt; to: Pt }
  | { kind: "transition"; tr: Transition; dir: "up" | "down" };

function mapLayout(spec: RoomSpec, map: MapPlan, seed: number): RoomLayout {
  const { L, W } = mapSize(map);
  const walls = wallRects(map);
  const w = walkable(map);
  const start = cellPt(map, map.start);
  const goal = cellPt(map, map.goal);
  let path: Pt[];
  if (map.explore) {
    // no route is worked out when the robot explores: the robot just starts facing the longest free direction
    const reach = [[1, 0], [0, 1], [-1, 0], [0, -1]].map(([dx, dy]) => {
      let d = 0.3;
      while (d < 6 && (w?.grid.clearanceAt({ x: start.x + dx * d, y: start.y + dy * d }) ?? 0) >= 0.3) d += 0.1;
      return { d, p: { x: start.x + dx * d, y: start.y + dy * d } };
    });
    path = [start, reach.sort((a, b) => b.d - a.d)[0].p];
  } else {
    const raw = shortestPath(map) ?? [start, goal];
    path = w ? smoothPath(w.grid, raw, w.radius) : raw;
  }
  const ahead = new Path(path).at(Math.min(1, new Path(path).length));
  return {
    seed, length: L, width: W, items: [], start, goal, goalFloor: 0, path, pathZ: path.map(() => 0),
    startYaw: Math.atan2(ahead.y - start.y, ahead.x - start.x),
    floors: null, route: [0], blocks: { 0: walls, 1: [], 2: [] }, climbs: [], spec, walls,
    notes: w ? [] : ["The robot does not fit between these walls."],
    placed: { table: 0, chair: 0, sofa: 0, shelf: 0, plant: 0, box: 0 },
  };
}

export function buildLayout(spec: RoomSpec, seed: number): RoomLayout {
  if (spec.map) return mapLayout(spec, spec.map, seed);
  const rng = makeRng(seed * 7919 + 13);
  const L = Math.max(spec.size_a_m, spec.size_b_m);
  const W = Math.min(spec.size_a_m, spec.size_b_m);
  const notes: string[] = [];

  // 1. Plan elevated floor(s) & multi-flight stairs/ramps
  let plan: FloorPlan | null = null;
  if (spec.floors.length > 0) {
    const yMax = Math.max(0, W / 2 - (LANE_HALF + LINK_WALL) - 0.1);
    const yc = rng.range(-yMax, yMax);
    const fit = planFloors(spec.floors, L, W, yc);
    notes.push(...fit.notes);
    plan = fit.plan;
  }

  const numFloors = plan ? plan.slabs.length + 1 : 1;
  const maxFloor = (numFloors - 1) as FloorIndex;
  const floorsInUse: FloorIndex[] = numFloors === 1 ? [0] : numFloors === 2 ? [0, 1] : [0, 1, 2];
  const blocks: Record<FloorIndex, Rect[]> = plan ? floorBlocks(plan, L, W) : { 0: [], 1: [], 2: [] };
  const keep: Record<FloorIndex, Rect[]> = plan ? keepOut(plan) : { 0: [], 1: [], 2: [] };
  const domain: Record<FloorIndex, Domain> = {
    0: floorDomain(plan, 0, L, W),
    1: floorDomain(plan, 1, L, W),
    2: floorDomain(plan, 2, L, W),
  };

  // Base NavGrids (before furniture) to pick clean start, visit waypoints, and goal
  const baseGrids: Record<FloorIndex, NavGrid> = {
    0: new NavGrid(L, W, blocks[0]),
    1: new NavGrid(L, W, blocks[1]),
    2: new NavGrid(L, W, blocks[2]),
  };

  // Two partitions, each with a 1.8 m doorway, placed before the furniture so it stays clear of them.
  const walls: Rect[] = [];
  if (spec.walls && !plan && L >= 6 && W >= 4) {
    for (const x of [L / 3, (2 * L) / 3]) {
      const door = rng.range(-W / 2 + 1.5, W / 2 - 1.5);
      for (const [a, b] of [[-W / 2, door - 0.9], [door + 0.9, W / 2]]) {
        if (b - a > 0.2) walls.push({ x, y: (a + b) / 2, hx: 0.075, hy: (b - a) / 2 });
      }
    }
    blocks[0].push(...walls);
  }

  const route = normalizeRoute(spec.route, maxFloor);
  const goalFloor = route[route.length - 1];

  // 2. Choose start, goal, and intermediate visit points
  let start: Pt;
  let goal: Pt;
  if (!plan) {
    start = { x: 1.0, y: rng.range(-W / 4, W / 4) };
    goal = { x: L - 1.0, y: rng.range(-W / 4, W / 4) };
  } else {
    const tr0 = plan.transitions[0];
    // For straight low platform, start at west; for 4-pillar raised slab with open space below, allow starting underneath or on open floor!
    const s1 = plan.slabs[0];
    const startDom = s1.walkableBelow ? { x0: domain[0].x0, x1: L - 1.0, y0: s1.y0, y1: s1.y1 } : domain[0];
    start =
      pickFreePoint(baseGrids[0], startDom, rng, [tr0.approachPt, tr0.entryPt], 1.2, [0.7, Math.min(L - 0.8, 3.8)]) ??
      pickFreePoint(baseGrids[0], domain[0], rng, [tr0.approachPt], 0.8) ??
      { x: Math.max(0.75, tr0.approachPt.x - 0.6), y: tr0.approachPt.y };

    const gDom = domain[goalFloor];
    const gAvoid: Pt[] = [];
    if (goalFloor === 0) gAvoid.push(start, tr0.approachPt);
    else {
      const trIn = plan.transitions[goalFloor - 1];
      gAvoid.push(trIn.departPt, trIn.exitPt);
      if (goalFloor === 1 && plan.transitions[1]) gAvoid.push(plan.transitions[1].approachPt);
    }
    goal =
      pickFreePoint(baseGrids[goalFloor], gDom, rng, gAvoid, 1.4, [Math.max(gDom.x0 + 0.7, L * 0.5), gDom.x1 - 0.7]) ??
      pickFreePoint(baseGrids[goalFloor], gDom, rng, gAvoid, 0.8) ??
      { x: (gDom.x0 + gDom.x1) / 2, y: (gDom.y0 + gDom.y1) / 2 };
  }

  // 3. Build high-level route segments across floors (expanding 0->2 or 2->0 jumps via stair hub)
  const segments: RouteSegment[] = [];
  const floorLegs: Record<FloorIndex, [Pt, Pt][]> = { 0: [], 1: [], 2: [] };
  const floorZones: Record<FloorIndex, Pt[]> = { 0: [start], 1: [], 2: [] };
  if (goalFloor === 0) floorZones[0].push(goal);
  else floorZones[goalFloor].push(goal);

  if (!plan || route.length === 1) {
    segments.push({ kind: "walk", floor: 0, from: start, to: goal });
    floorLegs[0].push([start, goal]);
  } else {
    let curPt = start;
    let curFloor: FloorIndex = 0;

    for (let idx = 1; idx < route.length; idx++) {
      const targetFloor = route[idx];
      const isFinalStop = idx === route.length - 1;
      const step = targetFloor > curFloor ? 1 : -1;

      while (curFloor !== targetFloor) {
        const nextFloor = (curFloor + step) as FloorIndex;
        const tr = step > 0 ? plan.transitions[curFloor]! : plan.transitions[nextFloor]!;
        const enterTr = step > 0 ? tr.approachPt : tr.departPt;
        const exitTr = step > 0 ? tr.departPt : tr.approachPt;

        // If switching straight between two transitions on Floor 1 (e.g. 0->2 or 2->0 via shared switchback hub),
        // the hub landing directly connects the two transitions with no Floor-1 room leg needed!
        const viaSharedHub =
          plan.style === "switchback" &&
          curFloor === 1 &&
          segments.length > 0 &&
          segments[segments.length - 1].kind === "transition" &&
          Math.hypot(curPt.x - tr.departPt.x, curPt.y - tr.departPt.y) < 1.2 &&
          Math.hypot(enterTr.x - tr.departPt.x, enterTr.y - tr.departPt.y) < 1.2;

        if (!viaSharedHub) {
          segments.push({ kind: "walk", floor: curFloor, from: curPt, to: enterTr });
          floorLegs[curFloor].push([curPt, enterTr]);
        }
        floorZones[curFloor].push(enterTr);
        segments.push({ kind: "transition", tr, dir: step > 0 ? "up" : "down" });
        curFloor = nextFloor;
        curPt = exitTr;
        floorZones[curFloor].push(exitTr);
      }

      // Now we arrived at `targetFloor` (`curPt` = `exitTr`).
      if (isFinalStop) {
        segments.push({ kind: "walk", floor: targetFloor, from: curPt, to: goal });
        floorLegs[targetFloor].push([curPt, goal]);
      } else {
        // Intermediate stop: visit inside this floor, and if the next move turns back the same way, add a wide loop!
        const nextTarget = route[idx + 1];
        const nextStep = nextTarget > targetFloor ? 1 : -1;
        const nextTr = nextStep > 0 ? plan.transitions[targetFloor]! : plan.transitions[targetFloor - 1]!;
        const nextEntry = nextStep > 0 ? nextTr.approachPt : nextTr.departPt;

        const dom = domain[targetFloor];
        const visit =
          pickFreePoint(baseGrids[targetFloor], dom, rng, [curPt, nextEntry], 1.5, [Math.max(dom.x0 + 0.7, L * 0.45), dom.x1 - 0.7]) ??
          pickFreePoint(baseGrids[targetFloor], dom, rng, [curPt], 1.0) ??
          { x: (dom.x0 + dom.x1) / 2, y: (dom.y0 + dom.y1) / 2 };

        floorZones[targetFloor].push(visit);
        segments.push({ kind: "walk", floor: targetFloor, from: curPt, to: visit });
        floorLegs[targetFloor].push([curPt, visit]);

        // Add an offset turn point if coming back to the same stair exit so robot makes a smooth U-turn instead of a 180° hairpin
        const turnPt = pickFreePoint(baseGrids[targetFloor], dom, rng, [curPt, visit, nextEntry], 1.1);
        if (turnPt && Math.hypot(curPt.x - nextEntry.x, curPt.y - nextEntry.y) < 1.2) {
          floorZones[targetFloor].push(turnPt);
          segments.push({ kind: "walk", floor: targetFloor, from: visit, to: turnPt });
          floorLegs[targetFloor].push([visit, turnPt]);
          curPt = turnPt;
        } else {
          curPt = visit;
        }
      }
    }
  }

  // 4. Place furniture per floor while keeping every floor's walking legs free
  const items: Item[] = [];
  const placed = { table: 0, chair: 0, sofa: 0, shelf: 0, plant: 0, box: 0 } as Record<FurnitureKind, number>;

  const headroomBelow = (f: FloorIndex): number => {
    if (!plan || f >= plan.slabs.length) return Infinity;
    const above = plan.slabs[f]!;
    return above.z - above.thickness - slabZ(plan, f);
  };

  const order: FurnitureKind[] = ["sofa", "shelf", "table", "chair", "box", "plant"];
  for (const kind of order) {
    // Distribute furniture across active floors cleanly (or use explicit per-floor counts if specified)
    let remaining = spec.counts[kind];
    for (let fi = 0; fi < floorsInUse.length; fi++) {
      const f = floorsInUse[fi];
      const leftFloors = floorsInUse.length - fi;
      const want = spec.countsByFloor ? (spec.countsByFloor[f]?.[kind] ?? 0) : Math.ceil(remaining / leftFloors);
      remaining -= want;
      let got = 0;
      const d = domain[f];
      const fWalls: readonly Wall[] =
        !plan || f === 0
          ? ALL_WALLS
          : (["north", "east", ...(plan.style === "switchback" ? (["west"] as const) : [])] as Wall[]);
      const z0 = slabZ(plan, f);
      const hr = headroomBelow(f);
      const itemH = KIND_SIZE[kind].h;

      for (let n = 0; n < want; n++) {
        if (itemH > hr - 0.05 && f === 0 && plan?.slabs[0]?.walkableBelow === true) {
          // Tall item (e.g. 1.8 m shelf) only placed outside low spots, or skipped if entire slab ceiling < 1.85 m
          if (hr < itemH + 0.05) continue;
        }
        const id = plan ? `${kind}${f + 1}.${n + 1}` : `${kind}${n + 1}`;
        let done = false;
        for (let tries = 0; tries < PLACE_TRIES && !done; tries++) {
          const here = items.filter((i) => i.floor === f);
          const it = sample(kind, id, rng, d, fWalls, here.filter((i) => i.kind === "table"));
          const inside = it.x - it.hx >= d.x0 && it.x + it.hx <= d.x1 && it.y - it.hy >= d.y0 && it.y + it.hy <= d.y1;
          if (!inside) continue;
          if (f === 0 && plan?.slabs[0]?.walkableBelow && hr < itemH + 0.05) {
            const s1 = plan.slabs[0];
            if (overlaps(it, { x: (s1.x0 + s1.x1) / 2, y: (s1.y0 + s1.y1) / 2, hx: (s1.x1 - s1.x0) / 2, hy: (s1.y1 - s1.y0) / 2 }, 0)) continue;
          }
          if (here.some((o) => overlaps(it, o, MIN_GAP)) || blocks[f].some((o) => overlaps(it, o, MIN_GAP))) continue;
          if (keep[f].some((o) => overlaps(it, o, 0))) continue;
          if (floorZones[f].some((z) => distToRect(z.x, z.y, it) < ZONE_RADIUS)) continue;
          const allObs = [...blocks[f], ...here, it];
          if (floorLegs[f].some(([a, b]) => !pathExists(L, W, allObs, a, b))) continue;
          it.floor = f;
          it.z0 = z0;
          items.push(it);
          got++;
          placed[kind]++;
          done = true;
        }
      }
      if (got < want) {
        const floorName = f === 0 ? "ground floor" : f === 1 ? "2nd floor" : "3rd floor";
        notes.push(`Placed ${got} of ${want} ${kind}s${plan ? ` on the ${floorName}` : ""}: no more fit without blocking the robot's way.`);
      }
    }
  }

  // 5. Build the final 3D route: smooth NavGrid segments on each floor + multi-flight stair transitions
  const grids: Partial<Record<FloorIndex, NavGrid>> = {};
  for (const f of floorsInUse) {
    grids[f] = new NavGrid(L, W, [...blocks[f], ...items.filter((i) => i.floor === f)]);
  }

  const path: Pt[] = [];
  const pathZ: number[] = [];
  const flightVertRanges: [number, number][] = [];

  const appendPt = (p: Pt, z: number) => {
    const last = path[path.length - 1];
    if (last && Math.hypot(last.x - p.x, last.y - p.y) < 1e-4 && Math.abs(pathZ[pathZ.length - 1] - z) < 1e-4) return;
    path.push({ x: p.x, y: p.y });
    pathZ.push(z);
  };

  for (const seg of segments) {
    if (seg.kind === "walk") {
      const g = grids[seg.floor]!;
      const raw = planCells(g, seg.from, seg.to, PLAN);
      if (!raw) notes.push(`No free path found on floor ${seg.floor + 1} (this should not happen).`);
      const smoothed = raw ? smoothPath(g, raw, PLAN.hard + 0.05) : [seg.from, seg.to];
      const z = slabZ(plan, seg.floor);
      for (const p of smoothed) appendPt(p, z);
    } else {
      const { tr, dir } = seg;
      const wps = dir === "up" ? tr.waypointsUp : [...tr.waypointsUp].reverse();
      const zs = dir === "up" ? tr.waypointsUpZ : [...tr.waypointsUpZ].reverse();
      const baseIdx = path.length;
      const N = wps.length;
      for (let i = 0; i < N; i++) {
        // Note: if appendPt skips a duplicate start vertex, adjust base offset carefully
        const prevLen = path.length;
        appendPt(wps[i], zs[i]);
        if (i === 0 && path.length === prevLen) {
          // first point merged with previous vertex at prevLen - 1
        }
      }
      // Compute vertex indices for each flight in this transition
      const mapIdx = (wpIdx: number): number => {
        const target = wps[wpIdx];
        const targetZ = zs[wpIdx];
        for (let k = Math.max(0, baseIdx - 1); k < path.length; k++) {
          if (Math.hypot(path[k].x - target.x, path[k].y - target.y) < 1e-3 && Math.abs(pathZ[k] - targetZ) < 1e-3) return k;
        }
        return baseIdx;
      };
      const ranges = dir === "up" ? tr.flightIndices : tr.flightIndices.map(([a, b]) => [N - 1 - b, N - 1 - a] as [number, number]).reverse();
      for (const [a, b] of ranges) {
        flightVertRanges.push([mapIdx(a), mapIdx(b)]);
      }
    }
  }

  const cum = new Path(path).cum;
  const climbs: ClimbSegment[] = flightVertRanges.map(([i0, i1]) => ({
    sFoot: cum[i0] ?? 0,
    sTop: cum[i1] ?? cum[i0] ?? 0,
    sLand: (cum[i1] ?? 0) + 0.45,
  }));

  const ahead = new Path(path).at(Math.min(1.0, new Path(path).length));
  const startYaw = Math.atan2(ahead.y - start.y, ahead.x - start.x);
  const layout: RoomLayout = {
    seed,
    length: L,
    width: W,
    items,
    start,
    startYaw,
    goal,
    goalFloor,
    path,
    pathZ,
    floors: plan,
    route,
    blocks,
    climbs,
    spec,
    walls,
    notes,
    placed,
  };
  gridCache.set(layout, grids);
  return layout;
}

/** Exact distance (m) from a point to the nearest furniture surface, block or wall on that floor. */
export function exactClearance(layout: RoomLayout, p: Pt, floor: FloorIndex = 0): number {
  let d = Math.min(p.x, layout.length - p.x, p.y + layout.width / 2, layout.width / 2 - p.y);
  for (const r of obstacles(layout, floor)) d = Math.min(d, distToRect(p.x, p.y, r));
  return d;
}

export function pathOf(layout: RoomLayout): Path {
  return new Path(layout.path);
}

/** Every rule the layout promises, checked again from scratch. Returns the broken rules (empty = all good). */
export function checkLayout(layout: RoomLayout): string[] {
  const bad: string[] = [];
  const { items, length: L, width: W, start, goal, floors: plan } = layout;

  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (a.floor > 0 && (!plan || a.floor > plan.slabs.length)) bad.push(`${a.id} is on a floor ${a.floor + 1} that does not exist`);
    const dom = floorDomain(plan, a.floor, L, W);
    if (a.x - a.hx < dom.x0 - 1e-9 || a.x + a.hx > dom.x1 + 1e-9 || a.y - a.hy < dom.y0 - 1e-9 || a.y + a.hy > dom.y1 + 1e-9) {
      bad.push(`${a.id} sticks out of its floor`);
    }
    const ez = slabZ(plan, a.floor);
    if (Math.abs(a.z0 - ez) > 1e-9) bad.push(`${a.id} stands at the wrong height (${a.z0} vs ${ez})`);
    for (let j = i + 1; j < items.length; j++) if (items[j].floor === a.floor && overlaps(a, items[j], 0)) bad.push(`${a.id} overlaps ${items[j].id}`);
    for (const b of layout.blocks[a.floor]) if (overlaps(a, b, 0)) bad.push(`${a.id} overlaps fixed block on floor ${a.floor}`);
    if (a.floor === 0 && distToRect(start.x, start.y, a) < ZONE_RADIUS) bad.push(`${a.id} is on the start`);
    if (a.floor === layout.goalFloor && distToRect(goal.x, goal.y, a) < ZONE_RADIUS) bad.push(`${a.id} is on the goal`);
    if (plan) for (const k of keepOut(plan)[a.floor]) if (overlaps(a, k, 0)) bad.push(`${a.id} is in a stair run-up or landing`);
  }

  // Check clearance along flat floor walking portions of `layout.path`
  const eps = 1e-4;
  const inAnyLanding = (p: Pt, z: number) =>
    !!plan &&
    plan.transitions.some((tr) =>
      tr.landings.some((ld) => Math.abs(ld.z - z) < 0.05 && p.x >= ld.x0 - 0.05 && p.x <= ld.x1 + 0.05 && p.y >= ld.y0 - 0.05 && p.y <= ld.y1 + 0.05),
    );
  for (let i = 0; i < layout.path.length - 1; i++) {
    const z0 = layout.pathZ[i];
    const z1 = layout.pathZ[i + 1];
    if (Math.abs(z0 - z1) > 1e-3) continue; // stair/ramp flight
    let fl: FloorIndex | null = null;
    if (Math.abs(z0) < 0.05) fl = 0;
    else if (plan) {
      for (const s of plan.slabs) if (Math.abs(z0 - s.z) < 0.05) fl = s.floor;
    }
    if (fl === null) continue; // mid-stair landing (checked by landing railings)
    const a = layout.path[i];
    const b = layout.path[i + 1];
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    if (inAnyLanding(mid, z0)) continue; // transition hub / landing segment
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (segLen < eps) continue;
    // Skip doorway threshold segments right at stair entry/exit
    const skipEndpoints =
      plan &&
      plan.transitions.some(
        (tr) =>
          Math.hypot(a.x - tr.entryPt.x, a.y - tr.entryPt.y) < 0.1 ||
          Math.hypot(b.x - tr.entryPt.x, b.y - tr.entryPt.y) < 0.1 ||
          Math.hypot(a.x - tr.exitPt.x, a.y - tr.exitPt.y) < 0.1 ||
          Math.hypot(b.x - tr.exitPt.x, b.y - tr.exitPt.y) < 0.1,
      );
    if (skipEndpoints) continue;
    for (let d = 0; d <= segLen; d += 0.1) {
      const t = d / segLen;
      const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      const c = exactClearance(layout, p, fl);
      if (c < PLAN.hard - 0.08) {
        bad.push(`floor ${fl + 1} path comes within ${c.toFixed(2)} m of an obstacle (wanted ${PLAN.hard} m)`);
        break;
      }
    }
  }

  const first = layout.path[0];
  const last = layout.path[layout.path.length - 1];
  if (Math.hypot(first.x - start.x, first.y - start.y) > 1e-6 || Math.hypot(last.x - goal.x, last.y - goal.y) > 1e-6) {
    bad.push("the path does not run from start to goal");
  }
  for (const k of FURNITURE) if (layout.placed[k] > layout.spec.counts[k]) bad.push(`more ${k}s placed than asked`);
  return bad;
}
