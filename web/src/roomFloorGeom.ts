// Spatial queries and MuJoCo/Three.js solid box builders for FloorPlan.
import type { Pt, Rect } from "./roomPlan.ts";
import type { FloorIndex } from "./roomSpec.ts";
import {
  LINK_WALL,
  MIN_HEADROOM,
  RAIL_HEIGHT,
  type Dir,
  type EdgeOpening,
  type Flight,
  type FloorPlace,
  type FloorPlan,
  type SolidBox,
} from "./roomFloorTypes.ts";

/** Quaternion for local +X tilted up by `tilt` rad (about Y) then rotated by `yaw` rad (about Z). */
function quatYawTilt(yaw: number, tilt: number): [number, number, number, number] {
  const cz = Math.cos(yaw / 2);
  const sz = Math.sin(yaw / 2);
  const cy = Math.cos(tilt / 2);
  const sy = Math.sin(tilt / 2);
  return [cz * cy, sz * sy, -cz * sy, sz * cy];
}

function dirYaw(dir: Dir): number {
  return dir === "+x" ? 0 : dir === "+y" ? Math.PI / 2 : dir === "-x" ? Math.PI : -Math.PI / 2;
}

function dirVec(dir: Dir): [number, number] {
  return dir === "+x" ? [1, 0] : dir === "-x" ? [-1, 0] : dir === "+y" ? [0, 1] : [0, -1];
}

/** Walkable rectangle domain of floor `f`. */
export function floorDomain(plan: FloorPlan | null, f: FloorIndex, L: number, W: number): { x0: number; x1: number; y0: number; y1: number } {
  if (!plan || f === 0) return { x0: 0, x1: L, y0: -W / 2, y1: W / 2 };
  const s = plan.slabs[f - 1];
  if (!s) return { x0: 0, x1: L, y0: -W / 2, y1: W / 2 };
  return { x0: s.x0, x1: s.x1, y0: s.y0, y1: s.y1 };
}

function flightRect(fl: Flight): Rect {
  const pad = LINK_WALL;
  const minX = Math.min(fl.xs, fl.xe);
  const maxX = Math.max(fl.xs, fl.xe);
  const minY = Math.min(fl.ys, fl.ye);
  const maxY = Math.max(fl.ys, fl.ye);
  const hx = fl.dir === "+x" || fl.dir === "-x" ? (maxX - minX) / 2 : fl.laneHalf + pad;
  const hy = fl.dir === "+y" || fl.dir === "-y" ? (maxY - minY) / 2 : fl.laneHalf + pad;
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, hx, hy };
}

/** Obstacles on each floor: the 4 pillars, low-headroom stairs/landings, and (only if low ceiling) low slabs. */
export function floorBlocks(plan: FloorPlan, L: number, W: number): Record<FloorIndex, Rect[]> {
  const blocks: Record<FloorIndex, Rect[]> = { 0: [], 1: [], 2: [] };
  const zOf = (f: FloorIndex) => (f === 0 ? 0 : (plan.slabs[f - 1]?.z ?? 0));

  for (const p of plan.pillars) {
    for (const f of [0, 1, 2] as FloorIndex[]) {
      if (f > plan.slabs.length) continue;
      const fz = zOf(f);
      if (p.z0 <= fz + 0.1 && p.z1 >= fz + 0.2) blocks[f].push({ x: p.x, y: p.y, hx: p.hx, hy: p.hy });
    }
  }

  // Ground floor: block slab footprint ONLY when ceiling is too low (< MIN_HEADROOM)
  const s1 = plan.slabs[0];
  if (s1 && !s1.walkableBelow) {
    blocks[0].push({ x: (s1.x0 + s1.x1) / 2, y: (s1.y0 + s1.y1) / 2, hx: (s1.x1 - s1.x0) / 2, hy: (s1.y1 - s1.y0) / 2 });
  }

  // Stairs & landings block any floor below them whose headroom is < MIN_HEADROOM
  for (const tr of plan.transitions) {
    for (const f of [0, 1] as const) {
      if (f > plan.slabs.length) continue;
      const fz = zOf(f);
      for (const fl of tr.flights) {
        if (fl.toZ <= fz + 0.05) continue;
        if (fl.fromZ - fl.thickness - fz < MIN_HEADROOM) blocks[f].push(flightRect(fl));
      }
      for (const ld of tr.landings) {
        if (ld.z <= fz + 0.05) continue;
        if (ld.z - ld.thickness - fz < MIN_HEADROOM) {
          blocks[f].push({ x: (ld.x0 + ld.x1) / 2, y: (ld.y0 + ld.y1) / 2, hx: (ld.x1 - ld.x0) / 2, hy: (ld.y1 - ld.y0) / 2 });
        }
      }
    }
  }

  // On elevated floors, block everything outside the slab so NavGrid & people stay strictly on the slab
  for (const s of plan.slabs) {
    const f = s.floor;
    if (s.x0 > 0.01) blocks[f].push({ x: s.x0 / 2, y: 0, hx: s.x0 / 2, hy: W / 2 });
    if (s.x1 < L - 0.01) blocks[f].push({ x: (s.x1 + L) / 2, y: 0, hx: (L - s.x1) / 2, hy: W / 2 });
    if (s.y0 > -W / 2 + 0.01) blocks[f].push({ x: L / 2, y: (-W / 2 + s.y0) / 2, hx: L / 2, hy: (s.y0 + W / 2) / 2 });
    if (s.y1 < W / 2 - 0.01) blocks[f].push({ x: L / 2, y: (s.y1 + W / 2) / 2, hx: L / 2, hy: (W / 2 - s.y1) / 2 });
  }
  return blocks;
}

/** Space kept empty of furniture around stair entries and doorways. */
export function keepOut(plan: FloorPlan): Record<FloorIndex, Rect[]> {
  const out: Record<FloorIndex, Rect[]> = { 0: [], 1: [], 2: [] };
  for (const tr of plan.transitions) {
    const f0 = tr.fromFloor;
    const f1 = tr.toFloor;
    out[f0].push({ x: (tr.approachPt.x + tr.entryPt.x) / 2, y: (tr.approachPt.y + tr.entryPt.y) / 2, hx: Math.abs(tr.approachPt.x - tr.entryPt.x) / 2 + 0.6, hy: Math.abs(tr.approachPt.y - tr.entryPt.y) / 2 + 0.9 });
    out[f1].push({ x: (tr.exitPt.x + tr.departPt.x) / 2, y: (tr.exitPt.y + tr.departPt.y) / 2, hx: Math.abs(tr.exitPt.x - tr.departPt.x) / 2 + 0.9, hy: Math.abs(tr.exitPt.y - tr.departPt.y) / 2 + 0.8 });
  }
  return out;
}

export function slabZ(plan: FloorPlan | null, floor: FloorIndex): number {
  if (!plan || floor === 0) return 0;
  return plan.slabs[floor - 1]?.z ?? 0;
}

/** Determine which floor the robot/person is standing on from its z height (null while on stairs). */
export function floorOfZ(plan: FloorPlan | null, z: number): FloorIndex | null {
  if (!plan) return 0;
  if (z < 0.12) return 0;
  for (const s of plan.slabs) {
    if (Math.abs(z - s.z) < 0.14) return s.floor;
  }
  return null;
}

/** Where a point is, given its surface elevation z (or torso z - 0.4). */
export function placeOf(plan: FloorPlan | null, _p: Pt, surfaceZ = 0): FloorPlace {
  if (!plan) return "ground";
  const f = floorOfZ(plan, surfaceZ);
  if (f === 0) return "ground";
  if (f === 1) return "second";
  if (f === 2) return "third";
  return "link";
}

// ---------------------------------------------------------------- Solid boxes for MuJoCo and Three.js

const shade = (t: number) => {
  const u = Math.min(1, Math.max(0, t / 6));
  return `${(0.66 + 0.10 * u).toFixed(2)} ${(0.61 + 0.10 * u).toFixed(2)} ${(0.55 + 0.09 * u).toFixed(2)}`;
};

/**
 * Walking surfaces (WORLD geoms in MuJoCo, seen by height scan): raised floor slabs, landings, and stairs/ramps.
 * Steps use STEP_THICK (8 cm) so the underside stays open air!
 */
export function terrainBoxes(plan: FloorPlan, _L: number, _W: number): SolidBox[] {
  const out: SolidBox[] = [];
  for (const s of plan.slabs) {
    out.push({
      name: `slab_${s.floor}`,
      x: (s.x0 + s.x1) / 2,
      y: (s.y0 + s.y1) / 2,
      z: s.z - s.thickness / 2,
      hx: (s.x1 - s.x0) / 2,
      hy: (s.y1 - s.y0) / 2,
      hz: s.thickness / 2,
      rgb: s.floor === 1 ? "0.80 0.72 0.58" : "0.76 0.69 0.56",
    });
  }
  for (const tr of plan.transitions) {
    for (const ld of tr.landings) {
      out.push({
        name: ld.id,
        x: (ld.x0 + ld.x1) / 2,
        y: (ld.y0 + ld.y1) / 2,
        z: ld.z - ld.thickness / 2,
        hx: (ld.x1 - ld.x0) / 2,
        hy: (ld.y1 - ld.y0) / 2,
        hz: ld.thickness / 2,
        rgb: "0.76 0.68 0.55",
      });
    }
    for (const fl of tr.flights) {
      const [dx, dy] = dirVec(fl.dir);
      const yaw = dirYaw(fl.dir);
      const run = Math.hypot(fl.xe - fl.xs, fl.ye - fl.ys);
      const dZ = fl.toZ - fl.fromZ;
      if (fl.steps) {
        const { n, rise, tread } = fl.steps;
        const alongX = fl.dir === "+x" || fl.dir === "-x";
        for (let i = 1; i <= n; i++) {
          const top = fl.fromZ + i * rise;
          const t = Math.min(fl.thickness, top);
          const cx = fl.xs + dx * (i - 0.5) * tread;
          const cy = fl.ys + dy * (i - 0.5) * tread;
          out.push({
            name: `${fl.id}_s${i}`,
            x: cx,
            y: cy,
            z: top - t / 2,
            hx: alongX ? tread / 2 : fl.laneHalf,
            hy: alongX ? fl.laneHalf : tread / 2,
            hz: t / 2,
            rgb: shade(top),
          });
        }
      } else {
        const theta = Math.atan2(dZ, run);
        const T = 0.16;
        const mx = (fl.xs + fl.xe) / 2;
        const my = (fl.ys + fl.ye) / 2;
        const mz = (fl.fromZ + fl.toZ) / 2;
        out.push({
          name: `${fl.id}_ramp`,
          x: mx + dx * (T / 2) * Math.sin(theta),
          y: my + dy * (T / 2) * Math.sin(theta),
          z: mz - (T / 2) * Math.cos(theta),
          hx: Math.hypot(run, dZ) / 2,
          hy: fl.laneHalf,
          hz: T / 2,
          quat: quatYawTilt(yaw, theta),
          rgb: "0.72 0.66 0.56",
        });
      }
    }
  }
  return out;
}

/** Subtract open intervals from [u0, u1], returning closed segments [a, b]. */
function subtractOpenings(u0: number, u1: number, gaps: [number, number][]): [number, number][] {
  const sorted = gaps
    .map(([a, b]): [number, number] => [Math.max(u0, Math.min(a, b)), Math.min(u1, Math.max(a, b))])
    .filter(([a, b]) => b - a > 0.01)
    .sort((p, q) => p[0] - q[0]);
  const out: [number, number][] = [];
  let cur = u0;
  for (const [a, b] of sorted) {
    if (a - cur > 0.04) out.push([cur, a]);
    cur = Math.max(cur, b);
  }
  if (u1 - cur > 0.04) out.push([cur, u1]);
  return out;
}

function addPerimeterRails(
  out: SolidBox[],
  prefix: string,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z: number,
  openings: EdgeOpening[],
  skipEdges: Set<string> = new Set(),
) {
  const rail = 0.06;
  const hz = RAIL_HEIGHT / 2;
  const cz = z + hz;
  const byEdge = (e: EdgeOpening["edge"]) => openings.filter((o) => o.edge === e).map((o): [number, number] => [o.a, o.b]);
  if (!skipEdges.has("west")) {
    subtractOpenings(y0, y1, byEdge("west")).forEach(([a, b], i) => {
      out.push({ name: `${prefix}_rw${i}`, x: x0 + rail / 2, y: (a + b) / 2, z: cz, hx: rail / 2, hy: (b - a) / 2, hz });
    });
  }
  if (!skipEdges.has("east")) {
    subtractOpenings(y0, y1, byEdge("east")).forEach(([a, b], i) => {
      out.push({ name: `${prefix}_re${i}`, x: x1 - rail / 2, y: (a + b) / 2, z: cz, hx: rail / 2, hy: (b - a) / 2, hz });
    });
  }
  if (!skipEdges.has("south")) {
    subtractOpenings(x0, x1, byEdge("south")).forEach(([a, b], i) => {
      out.push({ name: `${prefix}_rs${i}`, x: (a + b) / 2, y: y0 + rail / 2, z: cz, hx: (b - a) / 2, hy: rail / 2, hz });
    });
  }
  if (!skipEdges.has("north")) {
    subtractOpenings(x0, x1, byEdge("north")).forEach(([a, b], i) => {
      out.push({ name: `${prefix}_rn${i}`, x: (a + b) / 2, y: y1 - rail / 2, z: cz, hx: (b - a) / 2, hy: rail / 2, hz });
    });
  }
}

/** Side walls along every stair/ramp flight + railings around landings and open slab edges. (Not terrain.) */
export function railBoxes(plan: FloorPlan, _W: number): SolidBox[] {
  const out: SolidBox[] = [];
  for (const s of plan.slabs) {
    addPerimeterRails(out, `s${s.floor}`, s.x0, s.x1, s.y0, s.y1, s.z, s.openings);
  }
  for (const tr of plan.transitions) {
    for (const ld of tr.landings) {
      addPerimeterRails(out, ld.id, ld.x0, ld.x1, ld.y0, ld.y1, ld.z, ld.openings);
    }
    for (const fl of tr.flights) {
      const [dx, dy] = dirVec(fl.dir);
      const yaw = dirYaw(fl.dir);
      const run = Math.hypot(fl.xe - fl.xs, fl.ye - fl.ys);
      const dZ = fl.toZ - fl.fromZ;
      const theta = Math.atan2(dZ, run);
      const wallH = RAIL_HEIGHT + fl.thickness;
      const mx = (fl.xs + fl.xe) / 2;
      const my = (fl.ys + fl.ye) / 2;
      const mz = (fl.fromZ + fl.toZ) / 2 + (RAIL_HEIGHT - fl.thickness) / 2;
      // Normal left vector (-dy, dx) in XY
      const off = fl.laneHalf + LINK_WALL / 2;
      for (const [idx, sgn] of [[0, -1], [1, 1]] as const) {
        out.push({
          name: `${fl.id}_w${idx}`,
          x: mx - dy * sgn * off,
          y: my + dx * sgn * off,
          z: mz,
          hx: Math.hypot(run, dZ) / 2 + 0.06,
          hy: LINK_WALL / 2,
          hz: wallH / 2,
          quat: quatYawTilt(yaw, theta),
        });
      }
    }
  }
  return out;
}

/** The 4 structural pillars supporting the elevated floor slabs. (Not terrain.) */
export function pillarBoxes(plan: FloorPlan): SolidBox[] {
  return plan.pillars.map((p) => ({
    name: p.name,
    x: p.x,
    y: p.y,
    z: (p.z0 + p.z1) / 2,
    hx: p.hx,
    hy: p.hy,
    hz: (p.z1 - p.z0) / 2,
  }));
}

/** One line describing the elevated floors and stair configuration. */
export function describeFloors(plan: FloorPlan): string {
  const totalFlights = plan.transitions.reduce((s, t) => s + t.flights.length, 0);
  const fStr = plan.heights.map((h, i) => `${i === 0 ? "2nd" : "3rd"} floor ${h.toFixed(2)} m up`).join(", ");
  const styleStr = plan.style === "straight" ? "straight" : plan.style === "l-turn" ? "L-turn (90°)" : "switchback (180°)";
  const tr0 = plan.transitions[0];
  const sample = tr0.flights[0];
  const detail = sample.steps
    ? `${totalFlights} ${styleStr} stair flight${totalFlights > 1 ? "s" : ""} (${(sample.steps.rise * 100).toFixed(1)} cm steps)`
    : `${totalFlights} ${styleStr} ramp flight${totalFlights > 1 ? "s" : ""}`;
  return `${fStr} on 4 pillars (open space below), reached by ${detail}`;
}
