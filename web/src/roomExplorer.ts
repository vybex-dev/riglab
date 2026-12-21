// The robot finds its own way through a maze. It only knows what it has seen from where it has been:
// it walks to the nearest unexplored opening, backs out of dead ends, and heads for the exit once it sees it.
import { cellPt, MAP_CELL, walkable, type MapPlan } from "./roomMap.ts";
import { NavGrid, Path, smoothPath, type Pt } from "./roomPlan.ts";
import { PathPilot, type Command, type Pose } from "./roomPilot.ts";

export const SIGHT = 2.0; // m

export class Explorer {
  /** Where the robot has really walked. */
  trail: Pt[] = [];
  private readonly map: MapPlan;
  private readonly open: Uint8Array;
  private readonly grid: NavGrid;
  private readonly known: Uint8Array;
  private leg: PathPilot | null = null;
  private target = -1;
  private ticks = 0;

  constructor(map: MapPlan) {
    const w = walkable(map);
    if (!w) throw new Error("the robot does not fit through this maze");
    this.map = map;
    this.open = w.open;
    this.grid = w.grid;
    this.known = new Uint8Array(map.wall.length);
  }

  reset() {
    this.known.fill(0);
    this.trail = [];
    this.leg = null;
    this.target = -1;
    this.ticks = 0;
  }

  /** Share of the walkable cells seen so far. */
  get explored(): number {
    let seen = 0;
    let all = 0;
    this.open.forEach((o, i) => {
      all += o;
      seen += o & this.known[i];
    });
    return seen / Math.max(1, all);
  }

  get remaining(): number {
    return this.leg && this.target === this.map.goal ? this.leg.remaining : Infinity;
  }

  private cellAt(p: Pt): number {
    const { nx, ny } = this.map;
    const x = Math.min(nx - 1, Math.max(0, Math.floor(p.x / MAP_CELL)));
    const y = Math.min(ny - 1, Math.max(0, Math.floor(p.y / MAP_CELL + ny / 2)));
    return y * nx + x;
  }

  /** Cast rays all round; each one stops at the first wall. */
  private look(p: Pt) {
    for (let a = 0; a < 2 * Math.PI; a += 0.05)
      for (let r = 0; r <= SIGHT; r += MAP_CELL / 2) {
        const i = this.cellAt({ x: p.x + r * Math.cos(a), y: p.y + r * Math.sin(a) });
        this.known[i] = 1;
        if (this.map.wall[i]) break;
      }
  }

  private around(i: number): number[] {
    const { nx, wall } = this.map;
    return [i % nx ? i - 1 : -1, i % nx < nx - 1 ? i + 1 : -1, i - nx, i + nx].filter((n) => n >= 0 && n < wall.length);
  }

  private isFrontier = (i: number) => this.around(i).some((n) => !this.known[n]);

  /** Cheapest walk over seen ground to the exit, or else to the nearest unexplored edge. Keeps off the walls. */
  private plan(from: Pt): { cells: number[]; target: number } | null {
    let start = this.cellAt(from);
    if (!this.open[start]) {
      const gap = (i: number) => Math.hypot(cellPt(this.map, i).x - from.x, cellPt(this.map, i).y - from.y);
      this.open.forEach((o, i) => {
        if (o && (!this.open[start] || gap(i) < gap(start))) start = i;
      });
    }
    const cost = new Map<number, number>([[start, 0]]);
    const prev = new Map<number, number>();
    const buckets: number[][] = [[start]];
    let frontier = -1;
    let goal = false;
    for (let c = 0; c < buckets.length && !goal; c++)
      for (const i of buckets[c] ?? []) {
        if (cost.get(i) !== c) continue;
        if (i === this.map.goal && this.known[i]) {
          goal = true;
          break;
        }
        if (frontier < 0 && i !== start && this.isFrontier(i)) frontier = i;
        for (const n of this.around(i)) {
          if (!this.open[n] || !this.known[n]) continue;
          const d = c + (this.grid.clearanceAt(cellPt(this.map, n)) < 0.7 ? 4 : 1);
          if (d >= (cost.get(n) ?? Infinity)) continue;
          cost.set(n, d);
          prev.set(n, i);
          (buckets[d] ??= []).push(n);
        }
      }
    const target = goal ? this.map.goal : frontier;
    if (target < 0) return null;
    const cells = [target];
    while (prev.has(cells[0])) cells.unshift(prev.get(cells[0])!);
    return { cells, target };
  }

  command(pose: Pose, speedLimit = 1): Command {
    const here = { x: pose.x, y: pose.y };
    const last = this.trail[this.trail.length - 1];
    if (!last || Math.hypot(last.x - here.x, last.y - here.y) > 0.2) this.trail.push(here);
    if (this.ticks++ % 10 === 0) {
      this.look(here);
      // replan when there is nothing left to learn at the target, or the exit has come into view
      const stale = this.target !== this.map.goal && (this.known[this.map.goal] === 1 || (this.target >= 0 && !this.isFrontier(this.target)));
      if (stale) this.leg = null;
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!this.leg) {
        const next = this.plan(here);
        if (!next) break;
        this.target = next.target;
        const pts = [here, ...next.cells.map((i) => cellPt(this.map, i))];
        const smooth = smoothPath(this.grid, pts, 0.65);
        this.leg = new PathPilot(new Path(smooth), cellPt(this.map, next.target));
      }
      const cmd = this.leg.command(pose, speedLimit);
      if (!cmd.reached || this.target === this.map.goal) return cmd;
      // standing at an unexplored edge: everything next to it has now been seen
      this.known[this.target] = 1;
      for (const n of this.around(this.target)) this.known[n] = 1;
      this.leg = null;
    }
    return { speed: 0, turn: 0.5, reached: false, error: 0, offPath: 0 };
  }
}
