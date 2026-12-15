// Room safety, step 3: people who walk between random points.
//
// Each person is an upright capsule (22 cm radius, 1.64 m tall). A simple social force model moves them:
//   - a pull toward the next point of their own route (routes avoid furniture, planned like the robot's
//     but with a smaller body radius),
//   - a push away from other people and from furniture and walls, growing sharply when close,
//   - a hard rule that they are never inside furniture or a wall, and never inside each other.
// With a second floor, some people walk on each floor (the ground floor gets the odd one). Each stays on
// its own floor: the stairs or ramp are a solid wall to them, and they never use it.
// People do NOT react to the robot at all. That is on purpose: it is what the robot is tested against.
// Same layout, count and seed always give the same walk. Pure code, no DOM, no physics.
import { gridFor, makeRng, obstacles, type Rng, type RoomLayout } from "./roomLayout.ts";
import { Path, distToRect, planCells, smoothPath, type Pt, type Rect } from "./roomPlan.ts";

export const PERSON_RADIUS = 0.22;
export const PERSON_HEIGHT = 1.64;

const TAU = 0.5; // s, how quickly they reach their wanted velocity
const A_PEOPLE = 3.0; // m/s^2, push from another person at touching distance
const B_PEOPLE = 0.3; // m, how fast that push fades with distance
const A_WALL = 4.0;
const B_WALL = 0.25;
const LOOKAHEAD = 0.6; // m
const PLAN_PERSON = { hard: 0.32, soft: 0.6, softWeight: 1.5 };

export type Person = {
  id: number;
  /** 0 = ground floor, 1 = second floor. */
  floor: 0 | 1;
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Preferred walking speed (m/s). */
  pref: number;
  route: Path | null;
  s: number;
  target: Pt;
  /** Seconds left standing still at the last target. */
  pause: number;
};

export class Crowd {
  readonly people: Person[] = [];
  private readonly layout: RoomLayout;
  private readonly rng: Rng;
  /** What blocks walking on each floor (furniture, platform, stairs). */
  private readonly obs: [Rect[], Rect[]];

  constructor(layout: RoomLayout, count: number, seed: number) {
    this.layout = layout;
    this.rng = makeRng(seed * 104729 + 7);
    this.obs = [obstacles(layout, 0), obstacles(layout, 1)];
    const plan = layout.floors;
    for (let i = 0; i < count; i++) {
      const floor: 0 | 1 = plan && i % 2 === 1 ? 1 : 0;
      const grid = gridFor(layout, floor);
      // keep people off the places the robot starts, arrives and leaves a floor (only the first two exist without a second floor)
      const ends: [Pt, number][] = plan ? (floor === 0 ? [[layout.start, 1.5], [plan.approach, 1.2]] : [[plan.landing, 1.2], [layout.goal, 1.2]]) : [[layout.start, 1.5], [layout.goal, 1.2]];
      let p: Pt | null = null;
      for (let tries = 0; tries < 400 && !p; tries++) {
        const c = this.freePoint(0.5, floor);
        const farFromEnds = ends.every(([e, r]) => Math.hypot(c.x - e.x, c.y - e.y) > r);
        const farFromOthers = this.people.every((o) => o.floor !== floor || Math.hypot(o.x - c.x, o.y - c.y) > 0.8);
        if (farFromEnds && farFromOthers && grid.clearanceAt(c) >= 0.5) p = c;
      }
      if (!p) {
        if (plan) continue; // no space on this floor: the other floor may still have room
        break; // (single floor: stop here, as in stage 3, so its walks stay reproducible)
      }
      this.people.push({ id: i, floor, x: p.x, y: p.y, vx: 0, vy: 0, pref: Math.min(1.4, Math.max(0.8, 1.1 + 0.15 * (this.rng() + this.rng() + this.rng() - 1.5) * 2)), route: null, s: 0, target: p, pause: 0 });
    }
    for (const person of this.people) this.newTarget(person);
  }

  private freePoint(clear: number, floor: 0 | 1): Pt {
    const { length, width } = this.layout;
    const grid = gridFor(this.layout, floor);
    for (let tries = 0; tries < 200; tries++) {
      const p = { x: this.rng.range(clear, length - clear), y: this.rng.range(-width / 2 + clear, width / 2 - clear) };
      if (grid.clearanceAt(p) >= clear) return p;
    }
    return { x: floor === 1 && this.layout.floors ? (this.layout.floors.x2 + length) / 2 : length / 2, y: 0 };
  }

  private newTarget(p: Person) {
    const grid = gridFor(this.layout, p.floor);
    for (let tries = 0; tries < 12; tries++) {
      const t = this.freePoint(0.5, p.floor);
      if (Math.hypot(t.x - p.x, t.y - p.y) < 2) continue;
      const cells = planCells(grid, { x: p.x, y: p.y }, t, PLAN_PERSON);
      if (!cells) continue;
      p.route = new Path(smoothPath(grid, cells, PLAN_PERSON.hard + 0.03));
      p.s = 0;
      p.target = t;
      return;
    }
    p.route = null; // nowhere to go: stand still, try again next time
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
        const v0 = remaining < 0.8 ? p.pref * Math.max(0.3, remaining / 0.8) : p.pref; // ease in at the target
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
        if (o.floor !== p.floor) continue; // people on the other floor are not there for them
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
      const wallPush = (d: number, nx: number, ny: number) => {
        const f = A_WALL * Math.exp((R - d) / B_WALL);
        ax[i] += f * nx;
        ay[i] += f * ny;
      };
      wallPush(p.x, 1, 0);
      wallPush(L.length - p.x, -1, 0);
      wallPush(p.y + L.width / 2, 0, 1);
      wallPush(L.width / 2 - p.y, 0, -1);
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

  /** The hard rules: stay inside the walls, out of furniture, and out of each other. */
  private enforce() {
    const { people } = this;
    const L = this.layout;
    const R = PERSON_RADIUS;
    for (const p of people) {
      p.x = Math.min(L.length - R, Math.max(R, p.x));
      p.y = Math.min(L.width / 2 - R, Math.max(-L.width / 2 + R, p.y));
      for (const r of this.obs[p.floor]) {
        if (distToRect(p.x, p.y, r) >= R) continue;
        const nx = Math.min(r.x + r.hx, Math.max(r.x - r.hx, p.x));
        const ny = Math.min(r.y + r.hy, Math.max(r.y - r.hy, p.y));
        let dx = p.x - nx;
        let dy = p.y - ny;
        let d = Math.hypot(dx, dy);
        if (d < 1e-6) {
          // centre is inside the box: leave through the nearest face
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
        const vn = p.vx * dx + p.vy * dy;
        if (vn < 0) {
          p.vx -= vn * dx;
          p.vy -= vn * dy;
        }
      }
    }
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
  }
}
