// Room safety, step 3: people who walk between random points on each floor.
//
// Each person is an upright capsule (22 cm radius, 1.64 m tall). A simple social force model moves them:
//   - a pull toward the next point of their own route (routes avoid furniture, pillars, and low stairs),
//   - a push away from other people on the same floor and from furniture, pillars and walls,
//   - a hard rule that they stay inside their floor's boundary (never stepping off a raised slab),
//     never inside furniture/pillars, and never inside each other.
// People stay on their own floor and never use the stairs or ramp. Counts per floor are capped at 8
// (not combined across floors), and when not fixed by the prompt, counts vary per floor.
// Pure code, no DOM, no physics.
import { floorDomain, type FloorPlan } from "./roomFloors.ts";
import { gridFor, makeRng, obstacles, type Rng, type RoomLayout } from "./roomLayout.ts";
import { Path, distToRect, planCells, smoothPath, type Pt, type Rect } from "./roomPlan.ts";
import { ROOM_LIMITS, type FloorIndex } from "./roomSpec.ts";

export const PERSON_RADIUS = 0.22;
export const PERSON_HEIGHT = 1.64;

const TAU = 0.5;
const A_PEOPLE = 3.0;
const B_PEOPLE = 0.3;
const A_WALL = 4.0;
const B_WALL = 0.25;
const LOOKAHEAD = 0.6;
const PLAN_PERSON = { hard: 0.32, soft: 0.6, softWeight: 1.5 };

export type Person = {
  id: number;
  floor: FloorIndex;
  x: number;
  y: number;
  vx: number;
  vy: number;
  pref: number;
  route: Path | null;
  s: number;
  target: Pt;
  pause: number;
};

/** Compute how many people to place on each active floor (max 8 per floor, variable when unfixed). */
function allocatePerFloor(layout: RoomLayout, count: number, rng: Rng): number[] {
  const numFloors = layout.floors ? layout.floors.slabs.length + 1 : 1;
  const cap = ROOM_LIMITS.peoplePerFloor;
  if (numFloors === 1) return [Math.min(cap, Math.max(0, count))];

  const target = new Array(numFloors).fill(0);
  const freeFloors: number[] = [];
  let fixedSum = 0;
  for (let f = 0; f < numFloors; f++) {
    const fixed = layout.spec.peopleByFloor[f];
    if (fixed !== null && fixed !== undefined) {
      target[f] = Math.min(cap, Math.max(0, fixed));
      fixedSum += target[f];
    } else {
      freeFloors.push(f);
    }
  }
  let rem = Math.max(0, Math.min(numFloors * cap, count) - fixedSum);
  if (rem > 0 && freeFloors.length > 0) {
    // Variable distribution across free floors (not fixed 50/50), capped at 8 per floor
    while (rem > 0) {
      const avail = freeFloors.filter((f) => target[f] < cap);
      if (avail.length === 0) break;
      const pick = avail[Math.floor(rng() * avail.length) % avail.length];
      target[pick]++;
      rem--;
    }
  }
  return target;
}

export class Crowd {
  readonly people: Person[] = [];
  private readonly layout: RoomLayout;
  private readonly rng: Rng;
  private readonly obs: Record<FloorIndex, Rect[]>;

  constructor(layout: RoomLayout, count: number, seed: number) {
    this.layout = layout;
    this.rng = makeRng(seed * 104729 + 7);
    this.obs = {
      0: obstacles(layout, 0),
      1: obstacles(layout, 1),
      2: obstacles(layout, 2),
    };
    const plan = layout.floors;
    const perFloor = allocatePerFloor(layout, count, this.rng);

    let nextId = 0;
    for (let fi = 0; fi < perFloor.length; fi++) {
      const floor = fi as FloorIndex;
      const want = perFloor[fi];
      if (want <= 0) continue;
      const grid = gridFor(layout, floor);
      const ends = floorEnds(layout, plan, floor);

      for (let k = 0; k < want; k++) {
        let p: Pt | null = null;
        for (let tries = 0; tries < 400 && !p; tries++) {
          const c = this.freePoint(0.5, floor);
          const farFromEnds = ends.every(([e, r]) => Math.hypot(c.x - e.x, c.y - e.y) > r);
          const farFromOthers = this.people.every((o) => o.floor !== floor || Math.hypot(o.x - c.x, o.y - c.y) > 0.8);
          if (farFromEnds && farFromOthers && grid.clearanceAt(c) >= 0.5) p = c;
        }
        if (!p) {
          if (plan) continue;
          break;
        }
        this.people.push({
          id: nextId++,
          floor,
          x: p.x,
          y: p.y,
          vx: 0,
          vy: 0,
          pref: Math.min(1.4, Math.max(0.8, 1.1 + 0.15 * (this.rng() + this.rng() + this.rng() - 1.5) * 2)),
          route: null,
          s: 0,
          target: p,
          pause: 0,
        });
      }
    }
    for (const person of this.people) this.newTarget(person);
  }

  private freePoint(clear: number, floor: FloorIndex): Pt {
    const dom = floorDomain(this.layout.floors, floor, this.layout.length, this.layout.width);
    const grid = gridFor(this.layout, floor);
    const x0 = dom.x0 + clear;
    const x1 = Math.max(x0, dom.x1 - clear);
    const y0 = dom.y0 + clear;
    const y1 = Math.max(y0, dom.y1 - clear);
    for (let tries = 0; tries < 200; tries++) {
      const p = { x: this.rng.range(x0, x1), y: this.rng.range(y0, y1) };
      if (grid.clearanceAt(p) >= clear) return p;
    }
    return { x: (dom.x0 + dom.x1) / 2, y: (dom.y0 + dom.y1) / 2 };
  }

  private newTarget(p: Person) {
    const grid = gridFor(this.layout, p.floor);
    for (let tries = 0; tries < 12; tries++) {
      const t = this.freePoint(0.5, p.floor);
      if (Math.hypot(t.x - p.x, t.y - p.y) < 1.8) continue;
      const cells = planCells(grid, { x: p.x, y: p.y }, t, PLAN_PERSON);
      if (!cells) continue;
      p.route = new Path(smoothPath(grid, cells, PLAN_PERSON.hard + 0.03));
      p.s = 0;
      p.target = t;
      return;
    }
    p.route = null;
    p.pause = 1;
  }

  /** Advance everyone by dt seconds (use 0.02). */
  step(dt: number) {
    const { people } = this;
    const L = this.layout;
    const R = PERSON_RADIUS;
    const ax = new Float64Array(people.length);
    const ay = new Float64Array(people.length);
    for (let i = 0; i < people.length; i++) {
      const p = people[i];
      let wantX = 0;
      let wantY = 0;
      if (p.pause > 0) {
        p.pause -= dt;
      } else if (p.route) {
        p.s = p.route.project({ x: p.x, y: p.y }, p.s).s;
        const aim = p.route.at(p.s + LOOKAHEAD);
        const dx = aim.x - p.x;
        const dy = aim.y - p.y;
        const d = Math.hypot(dx, dy) || 1;
        const remaining = p.route.length - p.s;
        const v0 = remaining < 0.8 ? p.pref * Math.max(0.3, remaining / 0.8) : p.pref;
        wantX = (dx / d) * v0;
        wantY = (dy / d) * v0;
        if (remaining < 0.25) {
          p.pause = this.rng.range(0.3, 1.5);
          this.newTarget(p);
        }
      } else {
        this.newTarget(p);
      }
      ax[i] = (wantX - p.vx) / TAU;
      ay[i] = (wantY - p.vy) / TAU;

      for (let j = 0; j < people.length; j++) {
        if (j === i) continue;
        const o = people[j];
        if (o.floor !== p.floor) continue;
        const dx = p.x - o.x;
        const dy = p.y - o.y;
        const d = Math.hypot(dx, dy) || 1e-6;
        const f = A_PEOPLE * Math.exp((2 * R - d) / B_PEOPLE);
        ax[i] += (f * dx) / d;
        ay[i] += (f * dy) / d;
      }
      for (const r of this.obs[p.floor]) {
        const nx = Math.min(r.x + r.hx, Math.max(r.x - r.hx, p.x));
        const ny = Math.min(r.y + r.hy, Math.max(r.y - r.hy, p.y));
        const dx = p.x - nx;
        const dy = p.y - ny;
        const d = Math.hypot(dx, dy);
        if (d > 1.5 || d < 1e-6) continue;
        const f = A_WALL * Math.exp((R - d) / B_WALL);
        ax[i] += (f * dx) / d;
        ay[i] += (f * dy) / d;
      }
      const dom = floorDomain(L.floors, p.floor, L.length, L.width);
      const wallPush = (d: number, nx: number, ny: number) => {
        const f = A_WALL * Math.exp((R - d) / B_WALL);
        ax[i] += f * nx;
        ay[i] += f * ny;
      };
      wallPush(p.x - dom.x0, 1, 0);
      wallPush(dom.x1 - p.x, -1, 0);
      wallPush(p.y - dom.y0, 0, 1);
      wallPush(dom.y1 - p.y, 0, -1);
    }
    for (let i = 0; i < people.length; i++) {
      const p = people[i];
      p.vx += ax[i] * dt;
      p.vy += ay[i] * dt;
      const sp = Math.hypot(p.vx, p.vy);
      const cap = 1.5 * p.pref;
      if (sp > cap) {
        p.vx *= cap / sp;
        p.vy *= cap / sp;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
    }
    this.enforce();
  }

  /** The hard rules: stay inside floor bounds, out of furniture/pillars/stairs, and out of each other. */
  private enforce() {
    const { people } = this;
    const L = this.layout;
    const R = PERSON_RADIUS;
    for (let iter = 0; iter < 3; iter++) {
      for (let i = 0; i < people.length; i++)
        for (let j = i + 1; j < people.length; j++) {
          const a = people[i];
          const b = people[j];
          if (a.floor !== b.floor) continue;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const d = Math.hypot(dx, dy);
          if (d >= 2 * R || d < 1e-6) continue;
          const push = (2 * R - d) / 2;
          a.x -= (dx / d) * push;
          a.y -= (dy / d) * push;
          b.x += (dx / d) * push;
          b.y += (dy / d) * push;
        }
      for (const p of people) {
        const dom = floorDomain(L.floors, p.floor, L.length, L.width);
        p.x = Math.min(dom.x1 - R, Math.max(dom.x0 + R, p.x));
        p.y = Math.min(dom.y1 - R, Math.max(dom.y0 + R, p.y));
        for (const r of this.obs[p.floor]) {
          if (distToRect(p.x, p.y, r) >= R) continue;
          const nx = Math.min(r.x + r.hx, Math.max(r.x - r.hx, p.x));
          const ny = Math.min(r.y + r.hy, Math.max(r.y - r.hy, p.y));
          let dx = p.x - nx;
          let dy = p.y - ny;
          let d = Math.hypot(dx, dy);
          if (d < 1e-6) {
            const gx = r.hx - Math.abs(p.x - r.x);
            const gy = r.hy - Math.abs(p.y - r.y);
            if (gx < gy) {
              dx = p.x >= r.x ? 1 : -1;
              dy = 0;
              d = -gx;
            } else {
              dx = 0;
              dy = p.y >= r.y ? 1 : -1;
              d = -gy;
            }
          } else {
            dx /= d;
            dy /= d;
          }
          const push = R - d;
          p.x += dx * push;
          p.y += dy * push;
          if (iter === 0) {
            const vn = p.vx * dx + p.vy * dy;
            if (vn < 0) {
              p.vx -= vn * dx;
              p.vy -= vn * dy;
            }
          }
        }
        p.x = Math.min(dom.x1 - R, Math.max(dom.x0 + R, p.x));
        p.y = Math.min(dom.y1 - R, Math.max(dom.y0 + R, p.y));
      }
    }
  }
}

function floorEnds(layout: RoomLayout, plan: FloorPlan | null, floor: FloorIndex): [Pt, number][] {
  const out: [Pt, number][] = [];
  if (floor === 0) out.push([layout.start, 1.5]);
  if (floor === layout.goalFloor) out.push([layout.goal, 1.2]);
  if (plan) {
    for (const tr of plan.transitions) {
      if (tr.fromFloor === floor) out.push([tr.approachPt, 1.2]);
      if (tr.toFloor === floor) out.push([tr.departPt, 1.2]);
    }
  }
  return out;
}
