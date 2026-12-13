// Room safety: where is it free to walk?
//
// The room is a flat rectangle: x from 0 to `length`, y from -width/2 to +width/2 (MuJoCo axes).
// Furniture is a set of axis-aligned rectangles. A NavGrid stores, for every 10 cm cell, the distance
// to the nearest furniture surface or wall. A walker whose body has radius R can stand in a cell
// when that distance is at least R. The robot's head box is 0.72 m wide, so it plans with a large R.
//
// Used by the layout (is there still a free path?), by the people (where do I walk?) and by the
// robot's path follower. Pure code: no DOM, no physics.

export type Pt = { x: number; y: number };
/** Axis-aligned box seen from above: centre and half sizes (m). */
export type Rect = { x: number; y: number; hx: number; hy: number };

export const CELL = 0.1;

/** Distance from point to the outside of a rectangle (0 when inside). */
export function distToRect(px: number, py: number, r: Rect): number {
  const dx = Math.max(Math.abs(px - r.x) - r.hx, 0);
  const dy = Math.max(Math.abs(py - r.y) - r.hy, 0);
  return Math.hypot(dx, dy);
}

export class NavGrid {
  readonly length: number;
  readonly width: number;
  readonly rects: Rect[];
  readonly nx: number;
  readonly ny: number;
  readonly y0: number;
  /** Distance (m) from each cell centre to the nearest rectangle or wall. Row-major, index = iy * nx + ix. */
  readonly dist: Float32Array;

  constructor(length: number, width: number, rects: Rect[]) {
    this.length = length;
    this.width = width;
    this.rects = rects;
    this.nx = Math.round(length / CELL);
    this.ny = Math.round(width / CELL);
    this.y0 = -width / 2;
    this.dist = new Float32Array(this.nx * this.ny);
    for (let iy = 0; iy < this.ny; iy++)
      for (let ix = 0; ix < this.nx; ix++) {
        const p = this.center(ix, iy);
        let d = Math.min(p.x, length - p.x, p.y - this.y0, this.y0 + width - p.y); // walls
        for (const r of rects) d = Math.min(d, distToRect(p.x, p.y, r));
        this.dist[iy * this.nx + ix] = d;
      }
  }

  center(ix: number, iy: number): Pt {
    return { x: (ix + 0.5) * CELL, y: this.y0 + (iy + 0.5) * CELL };
  }
  cellOf(p: Pt): [number, number] {
    const ix = Math.min(this.nx - 1, Math.max(0, Math.floor(p.x / CELL)));
    const iy = Math.min(this.ny - 1, Math.max(0, Math.floor((p.y - this.y0) / CELL)));
    return [ix, iy];
  }
  /** Distance to the nearest obstacle at a point (nearest cell). */
  clearanceAt(p: Pt): number {
    const [ix, iy] = this.cellOf(p);
    return this.dist[iy * this.nx + ix];
  }

  /** Nearest cell with at least `radius` clearance, searching outward (for a start inside the margin). */
  nearestFree(p: Pt, radius: number): [number, number] | null {
    const [cx, cy] = this.cellOf(p);
    if (this.dist[cy * this.nx + cx] >= radius) return [cx, cy];
    let best: [number, number] | null = null;
    let bestD = Infinity;
    const R = 20;
    for (let dy = -R; dy <= R; dy++)
      for (let dx = -R; dx <= R; dx++) {
        const ix = cx + dx;
        const iy = cy + dy;
        if (ix < 0 || iy < 0 || ix >= this.nx || iy >= this.ny) continue;
        if (this.dist[iy * this.nx + ix] < radius) continue;
        const d = dx * dx + dy * dy;
        if (d < bestD) {
          bestD = d;
          best = [ix, iy];
        }
      }
    return best;
  }

  /** True when the straight segment keeps at least `radius` clearance everywhere (sampled every 5 cm). */
  lineFree(a: Pt, b: Pt, radius: number): boolean {
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.05));
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      if (this.clearanceAt({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }) < radius) return false;
    }
    return true;
  }
}

// ---------------------------------------------------------------- A*

class MinHeap {
  private keys: number[] = [];
  private vals: number[] = [];
  get size() {
    return this.keys.length;
  }
  push(key: number, val: number) {
    const k = this.keys;
    const v = this.vals;
    let i = k.length;
    k.push(key);
    v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= k[i]) break;
      [k[p], k[i]] = [k[i], k[p]];
      [v[p], v[i]] = [v[i], v[p]];
      i = p;
    }
  }
  pop(): number {
    const k = this.keys;
    const v = this.vals;
    const top = v[0];
    const lastK = k.pop()!;
    const lastV = v.pop()!;
    if (k.length) {
      k[0] = lastK;
      v[0] = lastV;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < k.length && k[l] < k[m]) m = l;
        if (r < k.length && k[r] < k[m]) m = r;
        if (m === i) break;
        [k[m], k[i]] = [k[i], k[m]];
        [v[m], v[i]] = [v[i], v[m]];
        i = m;
      }
    }
    return top;
  }
}

export type PlanOptions = {
  /** Cells closer than this to an obstacle are blocked. */
  hard: number;
  /** Between `hard` and this, cells cost extra, so the path keeps to the middle of free space. */
  soft: number;
  /** How much extra: a cell right at `hard` costs (1 + softWeight) per step. */
  softWeight: number;
};

const NEIGHBOURS: [number, number, number][] = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2],
];

/** Cheapest route over free cells (8 directions). null when the goal cannot be reached. */
export function planCells(grid: NavGrid, from: Pt, to: Pt, opt: PlanOptions): Pt[] | null {
  const s = grid.nearestFree(from, opt.hard);
  const g = grid.nearestFree(to, opt.hard);
  if (!s || !g) return null;
  const { nx, ny, dist } = grid;
  const N = nx * ny;
  const cost = new Float32Array(N).fill(Infinity);
  const prev = new Int32Array(N).fill(-1);
  const closed = new Uint8Array(N);
  const si = s[1] * nx + s[0];
  const gi = g[1] * nx + g[0];
  const heap = new MinHeap();
  const h = (i: number) => Math.hypot((i % nx) - g[0], Math.floor(i / nx) - g[1]);
  cost[si] = 0;
  heap.push(h(si), si);
  while (heap.size) {
    const cur = heap.pop();
    if (closed[cur]) continue;
    closed[cur] = 1;
    if (cur === gi) break;
    const cx = cur % nx;
    const cy = (cur / nx) | 0;
    for (const [dx, dy, len] of NEIGHBOURS) {
      const x = cx + dx;
      const y = cy + dy;
      if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
      const ni = y * nx + x;
      if (closed[ni]) continue;
      const d = dist[ni];
      if (d < opt.hard) continue;
      if (dx !== 0 && dy !== 0 && (dist[cy * nx + x] < opt.hard || dist[y * nx + cx] < opt.hard)) continue; // no corner cutting
      const extra = d < opt.soft ? (opt.softWeight * (opt.soft - d)) / (opt.soft - opt.hard) : 0;
      const c = cost[cur] + len * (1 + extra);
      if (c < cost[ni]) {
        cost[ni] = c;
        prev[ni] = cur;
        heap.push(c + h(ni), ni);
      }
    }
  }
  if (!closed[gi]) return null;
  const out: Pt[] = [];
  for (let i = gi; i !== -1; i = prev[i]) out.push(grid.center(i % nx, (i / nx) | 0));
  out.reverse();
  // Start and end at the exact asked points (they may sit between cell centres).
  out[0] = { ...from };
  out[out.length - 1] = { ...to };
  return out;
}

/** Remove waypoints that a straight line can skip while keeping `radius` clearance. */
export function smoothPath(grid: NavGrid, pts: Pt[], radius: number): Pt[] {
  if (pts.length <= 2) return pts.slice();
  const out: Pt[] = [pts[0]];
  let i = 0;
  while (i < pts.length - 1) {
    let j = pts.length - 1;
    while (j > i + 1 && !grid.lineFree(pts[i], pts[j], radius)) j--;
    out.push(pts[j]);
    i = j;
  }
  return out;
}

// ---------------------------------------------------------------- a path you can follow

export class Path {
  readonly cum: number[] = [0];
  readonly pts: Pt[];
  constructor(pts: Pt[]) {
    this.pts = pts;
    for (let i = 1; i < pts.length; i++) this.cum.push(this.cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  }
  get length(): number {
    return this.cum[this.cum.length - 1];
  }
  /** The point `s` metres along the path (clamped to the ends). */
  at(s: number): Pt {
    if (this.pts.length === 1 || s <= 0) return this.pts[0];
    if (s >= this.length) return this.pts[this.pts.length - 1];
    let i = 1;
    while (this.cum[i] < s) i++;
    const t = (s - this.cum[i - 1]) / (this.cum[i] - this.cum[i - 1] || 1);
    return { x: this.pts[i - 1].x + (this.pts[i].x - this.pts[i - 1].x) * t, y: this.pts[i - 1].y + (this.pts[i].y - this.pts[i - 1].y) * t };
  }
  /**
   * How far along the path the point `p` is (nearest point), searching only from `from` onward so the
   * answer never jumps back to an earlier part of a path that doubles back. Also returns the sideways
   * distance to the path.
   */
  project(p: Pt, from = 0): { s: number; off: number } {
    let bestS = from;
    let bestD = Infinity;
    for (let i = 1; i < this.pts.length; i++) {
      if (this.cum[i] < from) continue;
      const a = this.pts[i - 1];
      const b = this.pts[i];
      const vx = b.x - a.x;
      const vy = b.y - a.y;
      const len2 = vx * vx + vy * vy || 1e-9;
      let t = ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2;
      t = Math.min(1, Math.max(0, t));
      let s = this.cum[i - 1] + t * Math.sqrt(len2);
      if (s < from) s = from;
      const q = this.at(s);
      const d = Math.hypot(p.x - q.x, p.y - q.y);
      if (d < bestD) {
        bestD = d;
        bestS = s;
      }
      if (this.cum[i - 1] > from + 3) break; // only look a few metres ahead
    }
    return { s: bestS, off: bestD };
  }
}
