// A room read from a picture: a wall grid, the shortest path, and learning a maze by trial and error. Pure code.
import { NavGrid, planCells, type Pt, type Rect } from "./roomPlan.ts";

export const MAP_CELL = 0.3;
export type MapKind = "house" | "maze";
/** Cells are [iy * nx + ix], x along the room length, y from -width/2 upwards. */
export type MapPlan = { kind: MapKind; nx: number; ny: number; wall: Uint8Array; start: number; goal: number; route?: Pt[] };

export const mapSize = (m: MapPlan) => ({ L: m.nx * MAP_CELL, W: m.ny * MAP_CELL });
export const cellPt = (m: MapPlan, i: number): Pt => ({ x: ((i % m.nx) + 0.5) * MAP_CELL, y: (Math.floor(i / m.nx) + 0.5 - m.ny / 2) * MAP_CELL });

/** Wall cells merged into as few boxes as a simple greedy pass finds. */
export function wallRects(m: MapPlan): Rect[] {
  const used = new Uint8Array(m.wall.length);
  const free = (x: number, y: number) => m.wall[y * m.nx + x] && !used[y * m.nx + x];
  const out: Rect[] = [];
  for (let y = 0; y < m.ny; y++)
    for (let x = 0; x < m.nx; x++) {
      if (!free(x, y)) continue;
      let w = 1;
      let h = 1;
      while (x + w < m.nx && free(x + w, y)) w++;
      while (y + h < m.ny && Array.from({ length: w }, (_, k) => free(x + k, y + h)).every(Boolean)) h++;
      for (let j = y; j < y + h; j++) used.fill(1, j * m.nx + x, j * m.nx + x + w);
      out.push({ x: (x + w / 2) * MAP_CELL, y: (y + h / 2 - m.ny / 2) * MAP_CELL, hx: (w * MAP_CELL) / 2, hy: (h * MAP_CELL) / 2 });
    }
  return out;
}

/** Cells the robot's centre fits in: the widest margin that still joins start and goal. */
export function walkable(m: MapPlan): { grid: NavGrid; open: Uint8Array; radius: number } | null {
  const { L, W } = mapSize(m);
  const grid = new NavGrid(L, W, wallRects(m));
  for (const radius of [0.5, 0.42]) {
    const open = Uint8Array.from(m.wall, (_, i) => (grid.clearanceAt(cellPt(m, i)) >= radius ? 1 : 0));
    if (open[m.start] && open[m.goal] && distances(m, open, m.start)[m.goal] >= 0) return { grid, open, radius };
  }
  return null;
}

const near = (m: MapPlan, i: number) => [i % m.nx ? i - 1 : -1, i % m.nx < m.nx - 1 ? i + 1 : -1, i - m.nx, i + m.nx].filter((n) => n >= 0 && n < m.wall.length);

export function distances(m: MapPlan, open: Uint8Array, from: number): Int32Array {
  const d = new Int32Array(open.length).fill(-1);
  d[from] = 0;
  const q = [from];
  for (let k = 0; k < q.length; k++)
    for (const n of near(m, q[k]))
      if (open[n] && d[n] < 0) {
        d[n] = d[q[k]] + 1;
        q.push(n);
      }
  return d;
}

export function shortestPath(m: MapPlan): Pt[] | null {
  const w = walkable(m);
  if (!w) return null;
  return planCells(w.grid, cellPt(m, m.start), cellPt(m, m.goal), { hard: w.radius, soft: w.radius, softWeight: 0 });
}

export type Trial = { n: number; cells: number[]; solved: boolean; final: boolean };

/**
 * Learning real-time A*: the robot knows nothing about the way out. It sees only the neighbouring cells,
 * and remembers how costly each visited cell turned out to be. Trial after trial the route gets shorter.
 */
export function* explore(m: MapPlan, open: Uint8Array, maxTrials = 20000): Generator<Trial> {
  const cost = new Float64Array(open.length);
  const budget = 3 * open.reduce((a, b) => a + b, 0);
  for (let n = 1; n <= maxTrials; n++) {
    let at = m.start;
    let learned = false;
    const cells = [at];
    while (at !== m.goal && cells.length < budget) {
      let best = Infinity;
      let ties: number[] = [];
      for (const k of near(m, at)) {
        if (!open[k]) continue;
        if (cost[k] + 1 < best) [best, ties] = [cost[k] + 1, [k]];
        else if (cost[k] + 1 === best) ties.push(k);
      }
      if (!ties.length) return;
      if (best > cost[at]) [cost[at], learned] = [best, true];
      at = ties[Math.floor(Math.random() * ties.length)];
      cells.push(at);
    }
    const solved = at === m.goal;
    const final = solved && !learned;
    yield { n, cells, solved, final };
    if (final) return;
  }
}

/** Cut the loops out of a walked trail. */
export function withoutLoops(cells: number[]): number[] {
  const out: number[] = [];
  for (const c of cells) {
    const i = out.indexOf(c);
    if (i >= 0) out.length = i;
    out.push(c);
  }
  return out;
}
