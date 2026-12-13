// Room safety, step 2: a RoomSpec becomes a room. CODE decides every position, never the AI.
//
// Rules the layout always keeps:
//   - no two pieces overlap (there is at least a 3 cm gap), and nothing leaves the walls
//   - nothing stands on the start or the goal (0.9 m free around each)
//   - the robot has a free path from start to goal: a route whose every point stays at least
//     PLAN.hard metres from any furniture or wall (0.55 m: the robot's head box is 0.72 m wide)
// A piece that cannot be placed without breaking a rule is left out, and the notes say so.
// The same spec and seed always give the same room.
import { FURNITURE, type FurnitureKind, type RoomSpec } from "./roomSpec.ts";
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

export type Item = Rect & { id: string; kind: FurnitureKind; h: number; yaw: 0 | 90 };

export type RoomLayout = {
  seed: number;
  length: number; // x extent (the walking direction)
  width: number; // y extent, centred on y = 0
  items: Item[];
  start: Pt;
  /** Direction the robot faces at the start (rad): along the first metre of its route. */
  startYaw: number;
  goal: Pt;
  /** The free path, start to goal (the robot's route). */
  path: Pt[];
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

const gridCache = new WeakMap<RoomLayout, NavGrid>();
/** The navigation grid of a finished layout (built once). */
export function gridFor(layout: RoomLayout): NavGrid {
  let g = gridCache.get(layout);
  if (!g) {
    g = new NavGrid(layout.length, layout.width, layout.items);
    gridCache.set(layout, g);
  }
  return g;
}

const overlaps = (a: Rect, b: Rect, gap: number) => Math.abs(a.x - b.x) < a.hx + b.hx + gap && Math.abs(a.y - b.y) < a.hy + b.hy + gap;

function makeItem(kind: FurnitureKind, id: string, x: number, y: number, yaw: 0 | 90): Item {
  const s = KIND_SIZE[kind];
  const hx = (yaw === 0 ? s.w : s.d) / 2;
  const hy = (yaw === 0 ? s.d : s.w) / 2;
  return { id, kind, x, y, hx, hy, h: s.h, yaw };
}

/** A candidate position for one piece. Shelves and sofas stand against a wall, chairs prefer a table's side. */
function sample(kind: FurnitureKind, id: string, rng: Rng, L: number, W: number, tables: Item[]): Item {
  const yawFree: 0 | 90 = rng() < 0.5 ? 0 : 90;
  if (kind === "shelf" || kind === "sofa") {
    const wall = rng.pick(["south", "north", "west", "east"] as const);
    const along = wall === "south" || wall === "north";
    const it = makeItem(kind, id, 0, 0, along ? 0 : 90);
    const g = 0.02;
    if (along) {
      it.x = rng.range(it.hx + 0.1, L - it.hx - 0.1);
      it.y = wall === "south" ? -W / 2 + it.hy + g : W / 2 - it.hy - g;
    } else {
      it.y = rng.range(-W / 2 + it.hy + 0.1, W / 2 - it.hy - 0.1);
      it.x = wall === "west" ? it.hx + g : L - it.hx - g;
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
  it.x = rng.range(it.hx + m, L - it.hx - m);
  it.y = rng.range(-W / 2 + it.hy + m, W / 2 - it.hy - m);
  return it;
}

/** Is there still a free path from `start` to `goal` among these rectangles? */
export function pathExists(L: number, W: number, rects: Rect[], start: Pt, goal: Pt): boolean {
  return planCells(new NavGrid(L, W, rects), start, goal, PLAN) !== null;
}

export function buildLayout(spec: RoomSpec, seed: number): RoomLayout {
  const rng = makeRng(seed * 7919 + 13);
  const L = Math.max(spec.size_a_m, spec.size_b_m);
  const W = Math.min(spec.size_a_m, spec.size_b_m);
  const start: Pt = { x: 1.0, y: rng.range(-W / 4, W / 4) };
  const goal: Pt = { x: L - 1.0, y: rng.range(-W / 4, W / 4) };
  const notes: string[] = [];
  const items: Item[] = [];
  const placed = { table: 0, chair: 0, sofa: 0, shelf: 0, plant: 0, box: 0 } as Record<FurnitureKind, number>;

  // Biggest first, chairs after tables so they can stand beside them.
  const order: FurnitureKind[] = ["sofa", "shelf", "table", "chair", "box", "plant"];
  for (const kind of order) {
    for (let n = 0; n < spec.counts[kind]; n++) {
      const id = `${kind}${n + 1}`;
      let done = false;
      for (let tries = 0; tries < PLACE_TRIES && !done; tries++) {
        const it = sample(kind, id, rng, L, W, items.filter((i) => i.kind === "table"));
        const inside = it.x - it.hx >= 0 && it.x + it.hx <= L && it.y - it.hy >= -W / 2 && it.y + it.hy <= W / 2;
        if (!inside) continue;
        if (items.some((o) => overlaps(it, o, MIN_GAP))) continue;
        if (distToRect(start.x, start.y, it) < ZONE_RADIUS || distToRect(goal.x, goal.y, it) < ZONE_RADIUS) continue;
        if (!pathExists(L, W, [...items, it], start, goal)) continue; // would block the way
        items.push(it);
        placed[kind]++;
        done = true;
      }
    }
    if (placed[kind] < spec.counts[kind])
      notes.push(`Placed ${placed[kind]} of ${spec.counts[kind]} ${kind}s: no more fit without blocking the robot's way.`);
  }

  const grid = new NavGrid(L, W, items);
  const raw = planCells(grid, start, goal, PLAN);
  const path = raw ? smoothPath(grid, raw, PLAN.hard + 0.05) : [start, goal];
  if (!raw) notes.push("No free path found (this should not happen).");
  const ahead = new Path(path).at(1.0);
  const startYaw = Math.atan2(ahead.y - start.y, ahead.x - start.x);
  const layout: RoomLayout = { seed, length: L, width: W, items, start, startYaw, goal, path, spec, notes, placed };
  gridCache.set(layout, grid);
  return layout;
}

/** Exact distance (m) from a point to the nearest furniture surface or wall. */
export function exactClearance(layout: RoomLayout, p: Pt): number {
  let d = Math.min(p.x, layout.length - p.x, p.y + layout.width / 2, layout.width / 2 - p.y);
  for (const r of layout.items) d = Math.min(d, distToRect(p.x, p.y, r));
  return d;
}

export function pathOf(layout: RoomLayout): Path {
  return new Path(layout.path);
}

/** Every rule the layout promises, checked again from scratch. Returns the broken rules (empty = all good). */
export function checkLayout(layout: RoomLayout): string[] {
  const bad: string[] = [];
  const { items, length: L, width: W, start, goal } = layout;
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (a.x - a.hx < -1e-9 || a.x + a.hx > L + 1e-9 || a.y - a.hy < -W / 2 - 1e-9 || a.y + a.hy > W / 2 + 1e-9) bad.push(`${a.id} sticks out of the room`);
    for (let j = i + 1; j < items.length; j++) if (overlaps(a, items[j], 0)) bad.push(`${a.id} overlaps ${items[j].id}`);
    if (distToRect(start.x, start.y, a) < ZONE_RADIUS) bad.push(`${a.id} is on the start`);
    if (distToRect(goal.x, goal.y, a) < ZONE_RADIUS) bad.push(`${a.id} is on the goal`);
  }
  const route = new Path(layout.path);
  let worst = Infinity;
  for (let s = 0; s <= route.length; s += 0.05) worst = Math.min(worst, exactClearance(layout, route.at(s)));
  // The grid measures in 10 cm cells, so allow 7 cm of rounding.
  if (worst < PLAN.hard - 0.07) bad.push(`the path comes within ${worst.toFixed(2)} m of an obstacle (wanted ${PLAN.hard} m)`);
  const first = layout.path[0];
  const last = layout.path[layout.path.length - 1];
  if (Math.hypot(first.x - start.x, first.y - start.y) > 1e-6 || Math.hypot(last.x - goal.x, last.y - goal.y) > 1e-6) bad.push("the path does not run from start to goal");
  for (const k of FURNITURE) if (layout.placed[k] > layout.spec.counts[k]) bad.push(`more ${k}s placed than asked`);
  return bad;
}

