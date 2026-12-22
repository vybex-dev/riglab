// A room read from a picture: a wall grid, the shortest path, and learning a maze by trial and error. Pure code.
import { NavGrid, planCells, type Pt, type Rect } from "./roomPlan.ts";

export const MAP_CELL = 0.3;
export type MapKind = "house" | "maze";
/** Cells are [iy * nx + ix], x along the room length, y from -width/2 upwards. */
export type MapPlan = { kind: MapKind; nx: number; ny: number; wall: Uint8Array; start: number; goal: number; /** true: the robot is not given a path and has to find it. */ explore?: boolean };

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


/**
 * Widen the passages: shave one cell off each side of a thick wall. A cell is only removed when two more
 * wall cells lie behind it, so no wall is ever broken through, however narrow the picture drew the passage.
 */
export function widen(m: MapPlan): void {
  const before = m.wall.slice();
  const wallAt = (x: number, y: number) => x < 0 || y < 0 || x >= m.nx || y >= m.ny || before[y * m.nx + x] === 1;
  for (let y = 0; y < m.ny; y++)
    for (let x = 0; x < m.nx; x++) {
      if (!before[y * m.nx + x]) continue;
      const shave = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => !wallAt(x - dx, y - dy) && wallAt(x + dx, y + dy) && wallAt(x + 2 * dx, y + 2 * dy));
      if (shave) m.wall[y * m.nx + x] = 0;
    }
}
