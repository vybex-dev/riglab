// Room safety, step 2: a RoomSpec becomes a room. CODE decides every position, never the AI.
//
// Rules the layout always keeps:
//   - no two pieces overlap (there is at least a 3 cm gap), and nothing leaves the walls
//   - nothing stands on the start or the goal (0.9 m free around each)
//   - the robot has a free path from start to goal: a route whose every point stays at least
//     PLAN.hard metres from any furniture or wall (0.55 m: the robot's head box is 0.72 m wide)
// A piece that cannot be placed without breaking a rule is left out, and the notes say so.
// The same spec and seed always give the same room.
//
// With a second floor (roomFloors.ts) every rule is kept PER FLOOR: furniture is split between the floors
// (the ground floor gets the odd one), each floor has its own free path, and the route is
//   start -> run-up -> stairs or ramp (a straight line) -> landing -> goal on the second floor.
import { FURNITURE, type FurnitureKind, type RoomSpec } from "./roomSpec.ts";
import { LANE_HALF, LINK_WALL, floorBlocks, keepOut, planFloor, type FloorPlan } from "./roomFloors.ts";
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

/** How the robot plans. `hard` is the circle (m) that must stay clear of furniture and walls. */
export const PLAN: PlanOptions = { hard: 0.55, soft: 1.0, softWeight: 3 };
export const ZONE_RADIUS = 0.9; // free space kept around the start and the goal
const MIN_GAP = 0.03;
const PLACE_TRIES = 250;

/** `floor` 0 = ground, 1 = second floor; `z0` is the height of the floor it stands on. */
export type Item = Rect & { id: string; kind: FurnitureKind; h: number; yaw: 0 | 90; floor: 0 | 1; z0: number };

export type RoomLayout = {
  seed: number;
  length: number; // x extent (the walking direction)
  width: number; // y extent, centred on y = 0
  items: Item[];
  start: Pt;
  /** Direction the robot faces at the start (rad): along the first metre of its route. */
  startYaw: number;
  goal: Pt;
  /** The free path, start to goal (the robot's route). With a second floor it runs through the stairs or ramp. */
  path: Pt[];
  /** The second floor and its link, or null for a single floor. */
  floors: FloorPlan | null;
  /** What blocks walking on each floor besides furniture (the platform, the link housing). */
  blocks: { ground: Rect[]; upper: Rect[] };
  /** Distances along `path` (m): where the straight run-up starts, where the stairs or ramp starts and ends, and where the climb section ends. */
  climb: { sApproach: number; sFoot: number; sTop: number; sLand: number } | null;
  spec: RoomSpec;
  /** One line per thing the person should know: pieces that did not fit, and so on. */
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
export function obstacles(layout: RoomLayout, floor: 0 | 1 = 0): Rect[] {
  return [...(floor === 0 ? layout.blocks.ground : layout.blocks.upper), ...layout.items.filter((i) => i.floor === floor)];
}

const gridCache = new WeakMap<RoomLayout, [NavGrid?, NavGrid?]>();
/** The navigation grid of one floor of a finished layout (built once). */
export function gridFor(layout: RoomLayout, floor: 0 | 1 = 0): NavGrid {
  let pair = gridCache.get(layout);
  if (!pair) gridCache.set(layout, (pair = []));
  return (pair[floor] ??= new NavGrid(layout.length, layout.width, obstacles(layout, floor)));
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

/** A candidate position for one piece. Shelves and sofas stand against a wall, chairs prefer a table's side. */
function sample(kind: FurnitureKind, id: string, rng: Rng, dom: Domain, walls: readonly Wall[], tables: Item[]): Item {
  const yawFree: 0 | 90 = rng() < 0.5 ? 0 : 90;
  if (kind === "shelf" || kind === "sofa") {
    const wall = rng.pick(walls);
    const along = wall === "south" || wall === "north";
    const it = makeItem(kind, id, 0, 0, along ? 0 : 90);
    const g = 0.02;
    if (along) {
      it.x = rng.range(dom.x0 + it.hx + 0.1, dom.x1 - it.hx - 0.1);
      it.y = wall === "south" ? dom.y0 + it.hy + g : dom.y1 - it.hy - g;
    } else {
      it.y = rng.range(dom.y0 + it.hy + 0.1, dom.y1 - it.hy - 0.1);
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
  it.x = rng.range(dom.x0 + it.hx + m, dom.x1 - it.hx - m);
  it.y = rng.range(dom.y0 + it.hy + m, dom.y1 - it.hy - m);
  return it;
}

/** Is there still a free path from `start` to `goal` among these rectangles? */
export function pathExists(L: number, W: number, rects: Rect[], start: Pt, goal: Pt): boolean {
  return planCells(new NavGrid(L, W, rects), start, goal, PLAN) !== null;
}

const ALL_WALLS: readonly Wall[] = ["south", "north", "west", "east"];
const UPPER_WALLS: readonly Wall[] = ["south", "north", "east"]; // the west side of the second floor is its railing

export function buildLayout(spec: RoomSpec, seed: number): RoomLayout {
  const rng = makeRng(seed * 7919 + 13);
  const L = Math.max(spec.size_a_m, spec.size_b_m);
  const W = Math.min(spec.size_a_m, spec.size_b_m);
  const start: Pt = { x: 1.0, y: rng.range(-W / 4, W / 4) };
  const goal: Pt = { x: L - 1.0, y: rng.range(-W / 4, W / 4) };
  const notes: string[] = [];

  // The second floor, if any. (The lane's y is drawn after start and goal, so single-floor rooms are unchanged.)
  let plan: FloorPlan | null = null;
  if (spec.floor) {
    const yMax = W / 2 - (LANE_HALF + LINK_WALL) - 0.05; // the lane and its side walls stay inside the room
    const yc = rng.range(-yMax, yMax);
    const fit = planFloor(spec.floor, L, yc);
    notes.push(...fit.notes);
    plan = fit.plan;
  }
  const blocks = plan ? floorBlocks(plan, L, W) : { ground: [], upper: [] };
  const keep = plan ? keepOut(plan) : { ground: [], upper: [] };
  const floorsInUse: (0 | 1)[] = plan ? [0, 1] : [0];

  // Per floor: where the robot enters, where it must get to, what stays free, where furniture may stand.
  const from: Record<0 | 1, Pt> = { 0: start, 1: plan ? plan.landing : start };
  const to: Record<0 | 1, Pt> = { 0: plan ? plan.approach : goal, 1: goal };
  const zones: Record<0 | 1, Pt[]> = { 0: [start, to[0]], 1: [from[1], goal] };
  const domain: Record<0 | 1, Domain> = {
    0: { x0: 0, x1: L, y0: -W / 2, y1: W / 2 },
    1: { x0: plan ? plan.x2 : 0, x1: L, y0: -W / 2, y1: W / 2 },
  };
  const blockRects = (f: 0 | 1) => (f === 0 ? blocks.ground : blocks.upper);
  const keepRects = (f: 0 | 1) => (f === 0 ? keep.ground : keep.upper);

  const items: Item[] = [];
  const placed = { table: 0, chair: 0, sofa: 0, shelf: 0, plant: 0, box: 0 } as Record<FurnitureKind, number>;

  // Biggest first, chairs after tables so they can stand beside them.
  const order: FurnitureKind[] = ["sofa", "shelf", "table", "chair", "box", "plant"];
  for (const kind of order) {
    for (const f of floorsInUse) {
      const want = plan ? (f === 0 ? Math.ceil(spec.counts[kind] / 2) : Math.floor(spec.counts[kind] / 2)) : spec.counts[kind];
      let got = 0;
      for (let n = 0; n < want; n++) {
        const id = plan ? `${kind}${f + 1}.${n + 1}` : `${kind}${n + 1}`;
        let done = false;
        for (let tries = 0; tries < PLACE_TRIES && !done; tries++) {
          const here = items.filter((i) => i.floor === f);
          const it = sample(kind, id, rng, domain[f], f === 0 ? ALL_WALLS : UPPER_WALLS, here.filter((i) => i.kind === "table"));
          const d = domain[f];
          const inside = it.x - it.hx >= d.x0 && it.x + it.hx <= d.x1 && it.y - it.hy >= d.y0 && it.y + it.hy <= d.y1;
          if (!inside) continue;
          if (here.some((o) => overlaps(it, o, MIN_GAP)) || blockRects(f).some((o) => overlaps(it, o, MIN_GAP))) continue;
          if (keepRects(f).some((o) => overlaps(it, o, 0))) continue;
          if (zones[f].some((z) => distToRect(z.x, z.y, it) < ZONE_RADIUS)) continue;
          if (!pathExists(L, W, [...blockRects(f), ...here, it], from[f], to[f])) continue; // would block the way
          it.floor = f;
          it.z0 = f === 1 && plan ? plan.height : 0;
          items.push(it);
          got++;
          placed[kind]++;
          done = true;
        }
      }
      if (got < want) notes.push(`Placed ${got} of ${want} ${kind}s${plan ? (f === 0 ? " on the ground floor" : " on the second floor") : ""}: no more fit without blocking the robot's way.`);
    }
  }

  // The route: one free path per floor, joined by the straight stairs or ramp.
  const gridG = new NavGrid(L, W, [...blocks.ground, ...items.filter((i) => i.floor === 0)]);
  const rawG = planCells(gridG, from[0], to[0], PLAN);
  let path: Pt[] = rawG ? smoothPath(gridG, rawG, PLAN.hard + 0.05) : [from[0], to[0]];
  if (!rawG) notes.push("No free path found (this should not happen).");
  let climb: RoomLayout["climb"] = null;
  if (plan) {
    const gridU = new NavGrid(L, W, [...blocks.upper, ...items.filter((i) => i.floor === 1)]);
    const rawU = planCells(gridU, from[1], to[1], PLAN);
    if (!rawU) notes.push("No free path found on the second floor (this should not happen).");
    const upper = rawU ? smoothPath(gridU, rawU, PLAN.hard + 0.05) : [from[1], to[1]];
    const iFoot = path.length; // path[iFoot - 1] is the run-up start
    path = [...path, plan.foot, plan.top, plan.landing, ...upper.slice(1)];
    const cum = new Path(path).cum;
    climb = { sApproach: cum[iFoot - 1], sFoot: cum[iFoot], sTop: cum[iFoot + 1], sLand: cum[iFoot + 2] };
  }
  const ahead = new Path(path).at(1.0);
  const startYaw = Math.atan2(ahead.y - start.y, ahead.x - start.x);
  const layout: RoomLayout = { seed, length: L, width: W, items, start, startYaw, goal, path, floors: plan, blocks, climb, spec, notes, placed };
  gridCache.set(layout, [gridG]);
  return layout;
}

/** Exact distance (m) from a point to the nearest furniture surface, block or wall on that floor. */
export function exactClearance(layout: RoomLayout, p: Pt, floor: 0 | 1 = 0): number {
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
  const zones: Record<0 | 1, Pt[]> = plan ? { 0: [start, plan.approach], 1: [plan.landing, goal] } : { 0: [start, goal], 1: [] };
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (a.floor === 1 && !plan) bad.push(`${a.id} is on a second floor that does not exist`);
    const x0 = a.floor === 1 && plan ? plan.x2 : 0;
    if (a.x - a.hx < x0 - 1e-9 || a.x + a.hx > L + 1e-9 || a.y - a.hy < -W / 2 - 1e-9 || a.y + a.hy > W / 2 + 1e-9) bad.push(`${a.id} sticks out of its floor`);
    if (Math.abs(a.z0 - (a.floor === 1 && plan ? plan.height : 0)) > 1e-9) bad.push(`${a.id} stands at the wrong height`);
    for (let j = i + 1; j < items.length; j++) if (items[j].floor === a.floor && overlaps(a, items[j], 0)) bad.push(`${a.id} overlaps ${items[j].id}`);
    for (const b of a.floor === 0 ? layout.blocks.ground : layout.blocks.upper) if (overlaps(a, b, 0)) bad.push(`${a.id} is inside the ${a.floor === 0 ? "platform or the stairs" : "ground-floor side"}`);
    for (const z of zones[a.floor]) if (distToRect(z.x, z.y, a) < ZONE_RADIUS) bad.push(`${a.id} is on the start, the goal or the way in`);
    if (plan) for (const k of a.floor === 0 ? keepOut(plan).ground : keepOut(plan).upper) if (overlaps(a, k, 0)) bad.push(`${a.id} is in the run-up or the landing`);
  }
  // Clearance along each floor's part of the route (the straight link in between is checked separately).
  const route = new Path(layout.path);
  // the run-up to the foot ends AT the stairs, so its clearance is checked by the lane check below instead
  const sGround = layout.climb ? layout.climb.sApproach : route.length;
  const sUpper = layout.climb ? layout.climb.sLand : 0;
  let worst = Infinity;
  for (let s = 0; s <= route.length; s += 0.05) {
    if (layout.climb && s > sGround && s < sUpper) continue; // the straight run-up and the link
    worst = Math.min(worst, exactClearance(layout, route.at(s), layout.climb && s >= sUpper ? 1 : 0));
  }
  // The grid measures in 10 cm cells, so allow 7 cm of rounding.
  if (worst < PLAN.hard - 0.07) bad.push(`the path comes within ${worst.toFixed(2)} m of an obstacle (wanted ${PLAN.hard} m)`);
  if (plan && layout.climb) {
    const worstLane = Math.max(...[layout.climb.sApproach, layout.climb.sFoot, (layout.climb.sFoot + layout.climb.sTop) / 2, layout.climb.sTop, layout.climb.sLand].map((s) => Math.abs(route.at(s).y - plan.yc)));
    if (worstLane > 1e-6) bad.push("the stairs or ramp part of the route is not in the middle of its lane");
    if (plan.x2 + 2.3 > L + 1e-9) bad.push("the second floor is too shallow");
    if (Math.abs(layout.climb.sTop - layout.climb.sFoot - (plan.x2 - plan.xs)) > 1e-6) bad.push("the stairs or ramp part of the route has the wrong length");
  }
  const first = layout.path[0];
  const last = layout.path[layout.path.length - 1];
  if (Math.hypot(first.x - start.x, first.y - start.y) > 1e-6 || Math.hypot(last.x - goal.x, last.y - goal.y) > 1e-6) bad.push("the path does not run from start to goal");
  for (const k of FURNITURE) if (layout.placed[k] > layout.spec.counts[k]) bad.push(`more ${k}s placed than asked`);
  return bad;
}

