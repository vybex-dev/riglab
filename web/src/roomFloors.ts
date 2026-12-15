// Room safety, floors: raised 2nd and 3rd floor slabs on 4 pillars with empty space underneath,
// reached by auto-calculated multi-flight stairs (or ramps) that can turn 90° (L-turn) or 180° (switchback).
//
// Each elevated floor is a structural slab lifted on 4 corner pillars:
//   - When headroom below >= MIN_HEADROOM (1.68 m), people, furniture, and the robot walk freely underneath.
//   - Stair flights are sized to what the v1 policy climbs and descends reliably (5 to 7.8 cm risers,
//     30 to 35 cm treads, or 10-13° ramps, in 1.7-1.8 m wide lanes with side walls).
//   - Tall heights (up to 6 m per floor) are automatically split into 2, 4, 6 or 8 connected flights
//     with landings, keeping >= 1.32 m vertical clearance between stacked flights.
//
// Pure code: no DOM, no physics. roomLayout.ts places furniture and plans multi-floor routes;
// roomWorld.ts builds the terrain, 4 pillars, and railings in MuJoCo.
import type { FloorIndex, FloorSpec } from "./roomSpec.ts";
import type { Pt, Rect } from "./roomPlan.ts";

export const LANE_HALF = 0.85; // 1.70 m wide lane: head box is 0.72 m, gives comfortable sway margin
export const LINK_WALL = 0.1;
export const RAIL_HEIGHT = 0.55;
export const SLAB_THICK = 0.12;
export const STEP_THICK = 0.08;
export const PILLAR_HALF = 0.13; // 0.26 m x 0.26 m structural column
export const LANDING_SIZE = 1.8;
export const DEPTH_MIN = 2.2;
export const STAIR_TREAD = 0.35;
export const MIN_TREAD = 0.30;
export const MAX_RISE = 0.078;
export const TARGET_RISE = 0.068;
export const RAMP_DEG = 10;
export const MAX_RAMP_DEG = 13;
/** Clear space above a walking floor needed for 1.64 m people and 1.20 m robot to walk beneath. */
export const MIN_HEADROOM = 1.68;
/** Minimum vertical clearance between stacked stair flights (robot head top is 1.20 m). */
export const MIN_FLIGHT_HEADROOM = 1.30;

export type Dir = "+x" | "-x" | "+y" | "-y";
export type FloorPlace = "ground" | "link" | "second" | "third";

/** An axis-aligned box (centre and half sizes), optionally rotated by a MuJoCo quaternion [w, x, y, z]. */
export type SolidBox = {
  name: string;
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  quat?: [number, number, number, number];
  rgb?: string;
};

export type Pillar = {
  name: string;
  x: number;
  y: number;
  hx: number;
  hy: number;
  z0: number;
  z1: number;
};

export type EdgeOpening = {
  edge: "west" | "east" | "south" | "north";
  /** Interval [a, b] along y (for west/east) or x (for south/north) that stays open (no railing). */
  a: number;
  b: number;
};

export type Slab = {
  floor: 1 | 2;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  z: number;
  thickness: number;
  walkableBelow: boolean;
  openings: EdgeOpening[];
};

export type Flight = {
  id: string;
  fromZ: number;
  toZ: number;
  dir: Dir;
  /** Centerline start and end in XY. */
  xs: number;
  ys: number;
  xe: number;
  ye: number;
  laneHalf: number;
  link: "stairs" | "ramp";
  steps?: { n: number; rise: number; tread: number };
  slopeDeg?: number;
  thickness: number;
};

export type Landing = {
  id: string;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  z: number;
  thickness: number;
  openings: EdgeOpening[];
};

export type Transition = {
  fromFloor: 0 | 1;
  toFloor: 1 | 2;
  link: "stairs" | "ramp";
  flights: Flight[];
  landings: Landing[];
  /** Point on lower floor where the robot lines up before entering the first flight. */
  approachPt: Pt;
  /** Point on lower floor right at the foot of the first flight. */
  entryPt: Pt;
  /** Point on upper landing / exit onto upper floor. */
  exitPt: Pt;
  /** Point on upper floor clear of the doorway. */
  departPt: Pt;
  /** Centerline waypoints from entryPt through all flights & landings to exitPt (ascending). */
  waypointsUp: Pt[];
  /** Z coordinate at each point of waypointsUp. */
  waypointsUpZ: number[];
  /** Indices [iStart, iEnd] inside waypointsUp that are stair/ramp flights (rather than flat turn landings). */
  flightIndices: [number, number][];
};

export type FloorPlan = {
  style: "straight" | "l-turn" | "switchback";
  slabs: Slab[];
  pillars: Pillar[];
  transitions: Transition[];
  /** Elevation of each elevated floor: [H1] or [H1, H2]. */
  heights: number[];
  laneHalf: number;
};

export type FloorFit = { plan: FloorPlan | null; notes: string[] };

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

/** Step count for a vertical span dZ using risers in [0.05, MAX_RISE]. */
export function stairStepsFor(dZ: number): { n: number; rise: number } {
  const minN = Math.ceil(dZ / MAX_RISE - 1e-9);
  const targetN = Math.round(dZ / TARGET_RISE);
  const n = Math.max(1, Math.max(minN, targetN));
  return { n, rise: dZ / n };
}

/** Compute step count & tread (between MIN_TREAD and STAIR_TREAD) to fit `dZ` into `maxRun`. Returns null if impossible. */
function fitFlightStairs(dZ: number, maxRun: number): { n: number; rise: number; tread: number; run: number } | null {
  const minSteps = Math.max(1, Math.ceil(dZ / MAX_RISE - 1e-9));
  if (minSteps * MIN_TREAD > maxRun + 1e-9) return null;
  const maxSteps = Math.floor(maxRun / STAIR_TREAD + 1e-9);
  const ideal = Math.max(minSteps, Math.round(dZ / TARGET_RISE));
  if (ideal <= maxSteps) {
    const n = ideal;
    return { n, rise: dZ / n, tread: STAIR_TREAD, run: n * STAIR_TREAD };
  }
  if (minSteps <= maxSteps) {
    const n = maxSteps;
    return { n, rise: dZ / n, tread: STAIR_TREAD, run: n * STAIR_TREAD };
  }
  const n = minSteps;
  const tread = Math.max(MIN_TREAD, Math.min(STAIR_TREAD, Math.floor((maxRun / n) * 1000) / 1000));
  return { n, rise: dZ / n, tread, run: n * tread };
}

function fitFlightRamp(dZ: number, maxRun: number): { slopeDeg: number; run: number } | null {
  const minRun = dZ / Math.tan((MAX_RAMP_DEG * Math.PI) / 180);
  if (minRun > maxRun + 1e-9) return null;
  const idealRun = dZ / Math.tan((RAMP_DEG * Math.PI) / 180);
  const run = Math.min(maxRun, idealRun);
  const slopeDeg = (Math.atan2(dZ, run) * 180) / Math.PI;
  return { slopeDeg, run };
}

function make4Pillars(prefix: string, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Pillar[] {
  const inset = PILLAR_HALF + 0.08;
  const px0 = Math.min(x0 + inset, (x0 + x1) / 2);
  const px1 = Math.max(x1 - inset, (x0 + x1) / 2);
  const py0 = Math.min(y0 + inset, (y0 + y1) / 2);
  const py1 = Math.max(y1 - inset, (y0 + y1) / 2);
  return [
    { name: `${prefix}_sw`, x: px0, y: py0, hx: PILLAR_HALF, hy: PILLAR_HALF, z0, z1 },
    { name: `${prefix}_se`, x: px1, y: py0, hx: PILLAR_HALF, hy: PILLAR_HALF, z0, z1 },
    { name: `${prefix}_nw`, x: px0, y: py1, hx: PILLAR_HALF, hy: PILLAR_HALF, z0, z1 },
    { name: `${prefix}_ne`, x: px1, y: py1, hx: PILLAR_HALF, hy: PILLAR_HALF, z0, z1 },
  ];
}

function applySlabDim(req: number | null | undefined, minDim: number, maxDim: number, label: string, notes: string[]): number {
  if (req === null || req === undefined || !Number.isFinite(req)) return maxDim;
  const clamped = Math.min(maxDim, Math.max(minDim, Math.round(req * 100) / 100));
  if (Math.abs(clamped - req) > 1e-4) {
    notes.push(`${label} ${req} m adjusted to ${clamped.toFixed(2)} m (fits ${minDim.toFixed(1)} to ${maxDim.toFixed(2)} m here).`);
  }
  return clamped;
}

/** Try building a 1-flight straight plan (only for 2 floors with H <= 0.96 m). */
function tryStraightPlan(spec: FloorSpec, L: number, W: number, yc: number, notes: string[]): FloorPlan | null {
  const H = spec.height_m;
  if (H > 0.96 + 1e-9) return null;
  const laneHalf = LANE_HALF;
  const xs = 2.2;
  const maxRun = L - xs - DEPTH_MIN - 0.1;
  if (maxRun <= 0.5) return null;
  const st = spec.link === "stairs" ? fitFlightStairs(H, maxRun) : null;
  const rp = spec.link === "ramp" ? fitFlightRamp(H, maxRun) : null;
  if (spec.link === "stairs" && !st) return null;
  if (spec.link === "ramp" && !rp) return null;
  const run = st ? st.run : rp!.run;
  const x2 = xs + run;
  const margin = 0.06;
  const maxLen = L - margin - x2;
  const maxWid = W - 2 * margin;
  const slabLen = applySlabDim(spec.length_m, Math.min(DEPTH_MIN, maxLen), maxLen, "2nd floor length", notes);
  const slabWid = applySlabDim(spec.width_m, Math.min(2 * laneHalf + 0.4, maxWid), maxWid, "2nd floor width", notes);
  const slabX0 = x2;
  const slabX1 = x2 + slabLen;
  // Keep slab centered around yc while staying inside [-W/2+margin, W/2-margin]
  const y0Min = -W / 2 + margin;
  const y1Max = W / 2 - margin;
  let slabY0 = Math.min(yc - laneHalf - 0.2, Math.max(y0Min, yc - slabWid / 2));
  let slabY1 = slabY0 + slabWid;
  if (slabY1 > y1Max) {
    slabY1 = y1Max;
    slabY0 = slabY1 - slabWid;
  }

  const flight: Flight = {
    id: "f0_1",
    fromZ: 0,
    toZ: H,
    dir: "+x",
    xs,
    ys: yc,
    xe: x2,
    ye: yc,
    laneHalf,
    link: spec.link,
    steps: st ? { n: st.n, rise: st.rise, tread: st.tread } : undefined,
    slopeDeg: rp ? rp.slopeDeg : undefined,
    thickness: STEP_THICK,
  };
  const slab: Slab = {
    floor: 1,
    x0: slabX0,
    x1: slabX1,
    y0: slabY0,
    y1: slabY1,
    z: H,
    thickness: SLAB_THICK,
    walkableBelow: H - SLAB_THICK >= MIN_HEADROOM,
    openings: [{ edge: "west", a: yc - laneHalf, b: yc + laneHalf }],
  };
  const tr: Transition = {
    fromFloor: 0,
    toFloor: 1,
    link: spec.link,
    flights: [flight],
    landings: [],
    approachPt: { x: xs - 1.3, y: yc },
    entryPt: { x: xs, y: yc },
    exitPt: { x: x2, y: yc },
    departPt: { x: x2 + 0.85, y: yc },
    waypointsUp: [{ x: xs, y: yc }, { x: x2, y: yc }],
    waypointsUpZ: [0, H],
    flightIndices: [[0, 1]],
  };
  return {
    style: "straight",
    slabs: [slab],
    pillars: make4Pillars("p1", slabX0, slabX1, slabY0, slabY1, 0, H - SLAB_THICK),
    transitions: [tr],
    heights: [H],
    laneHalf,
  };
}

/** Try building a 2-flight L-turn plan (+x along south, 90° corner landing, +y along east onto slab). */
function tryLTurnPlan(spec: FloorSpec, L: number, W: number, notes: string[]): FloorPlan | null {
  const H = spec.height_m;
  const margin = 0.08;
  const laneHalf = LANE_HALF;
  const laneW = 2 * laneHalf;
  const yc1 = -W / 2 + margin + laneHalf;
  const xc2 = L - margin - laneHalf;
  const xCorner0 = L - margin - laneW;
  const yCorner1 = -W / 2 + margin + laneW;
  const maxRun1 = xCorner0 - (margin + 1.9);
  const maxRun2 = W / 2 - margin - DEPTH_MIN - yCorner1;
  if (maxRun1 < 1.2 || maxRun2 < 1.2) return null;

  // Split H proportional to available runs so steps have matching comfortable risers
  const frac1 = maxRun1 / (maxRun1 + maxRun2);
  const h1 = Math.round(H * frac1 * 100) / 100;
  const h2 = Math.round((H - h1) * 100) / 100;

  let st1: ReturnType<typeof fitFlightStairs> = null;
  let st2: ReturnType<typeof fitFlightStairs> = null;
  let rp1: ReturnType<typeof fitFlightRamp> = null;
  let rp2: ReturnType<typeof fitFlightRamp> = null;
  if (spec.link === "stairs") {
    st1 = fitFlightStairs(h1, maxRun1);
    st2 = fitFlightStairs(h2, maxRun2);
    if (!st1 || !st2) return null;
  } else {
    rp1 = fitFlightRamp(h1, maxRun1);
    rp2 = fitFlightRamp(h2, maxRun2);
    if (!rp1 || !rp2) return null;
  }
  const run1 = st1 ? st1.run : rp1!.run;
  const run2 = st2 ? st2.run : rp2!.run;
  const xs1 = xCorner0 - run1;
  const yTop = yCorner1 + run2;

  const maxSlabL = L - 2 * margin;
  const maxSlabW = W / 2 - margin - yTop;
  if (maxSlabW < DEPTH_MIN - 1e-6) return null;
  const slabLen = applySlabDim(spec.length_m, Math.min(2.4, maxSlabL), maxSlabL, "2nd floor length", notes);
  const slabWid = applySlabDim(spec.width_m, Math.min(DEPTH_MIN, maxSlabW), maxSlabW, "2nd floor width", notes);
  const slabX1 = L - margin;
  const slabX0 = slabX1 - slabLen;
  const slabY0 = yTop;
  const slabY1 = yTop + slabWid;

  const f1: Flight = {
    id: "l1",
    fromZ: 0,
    toZ: h1,
    dir: "+x",
    xs: xs1,
    ys: yc1,
    xe: xCorner0,
    ye: yc1,
    laneHalf,
    link: spec.link,
    steps: st1 ? { n: st1.n, rise: st1.rise, tread: st1.tread } : undefined,
    slopeDeg: rp1 ? rp1.slopeDeg : undefined,
    thickness: STEP_THICK,
  };
  const f2: Flight = {
    id: "l2",
    fromZ: h1,
    toZ: H,
    dir: "+y",
    xs: xc2,
    ys: yCorner1,
    xe: xc2,
    ye: yTop,
    laneHalf,
    link: spec.link,
    steps: st2 ? { n: st2.n, rise: st2.rise, tread: st2.tread } : undefined,
    slopeDeg: rp2 ? rp2.slopeDeg : undefined,
    thickness: STEP_THICK,
  };
  const land: Landing = {
    id: "l_corner",
    x0: xCorner0,
    x1: L - margin,
    y0: -W / 2 + margin,
    y1: yCorner1,
    z: h1,
    thickness: SLAB_THICK,
    openings: [
      { edge: "west", a: yc1 - laneHalf, b: yc1 + laneHalf },
      { edge: "north", a: xc2 - laneHalf, b: xc2 + laneHalf },
    ],
  };
  const slab: Slab = {
    floor: 1,
    x0: slabX0,
    x1: slabX1,
    y0: slabY0,
    y1: slabY1,
    z: H,
    thickness: SLAB_THICK,
    walkableBelow: H - SLAB_THICK >= MIN_HEADROOM,
    openings: [{ edge: "south", a: xc2 - laneHalf, b: xc2 + laneHalf }],
  };
  const tr: Transition = {
    fromFloor: 0,
    toFloor: 1,
    link: spec.link,
    flights: [f1, f2],
    landings: [land],
    approachPt: { x: Math.max(margin + 0.7, xs1 - 1.3), y: yc1 },
    entryPt: { x: xs1, y: yc1 },
    exitPt: { x: xc2, y: yTop },
    departPt: { x: xc2, y: yTop + 0.85 },
    waypointsUp: [
      { x: xs1, y: yc1 },
      { x: xCorner0, y: yc1 },
      { x: xc2, y: yc1 },
      { x: xc2, y: yCorner1 },
      { x: xc2, y: yTop },
    ],
    waypointsUpZ: [0, h1, h1, h1, H],
    flightIndices: [
      [0, 1],
      [3, 4],
    ],
  };
  return {
    style: "l-turn",
    slabs: [slab],
    pillars: make4Pillars("p1", slabX0, slabX1, slabY0, slabY1, 0, H - SLAB_THICK),
    transitions: [tr],
    heights: [H],
    laneHalf,
  };
}

/** Build one even-flight switchback transition between floor `fromFloor` (z0) and `toFloor` (z1). */
function buildSwitchbackTransition(
  fromFloor: 0 | 1,
  toFloor: 1 | 2,
  z0: number,
  z1: number,
  link: "stairs" | "ramp",
  hasUpperContinuation: boolean,
  xW0: number,
  xW1: number,
  xE0: number,
  xE1: number,
  yA0: number,
  ycA: number,
  ycB: number,
  yB1: number,
  laneHalf: number,
): Transition | null {
  const dH = z1 - z0;
  const maxRun = xE0 - xW1;
  if (maxRun < 1.2) return null;

  // Try even flight counts k = 2, 4, 6, 8, 10 (lowest k that fits comfortably and keeps vertical headroom >= MIN_FLIGHT_HEADROOM)
  for (const k of [2, 4, 6, 8, 10]) {
    const perFlightH = dH / k;
    if (k >= 4 && 2 * perFlightH - STEP_THICK < MIN_FLIGHT_HEADROOM) continue; // stacked flights need robot headroom
    const st = link === "stairs" ? fitFlightStairs(perFlightH, maxRun) : null;
    const rp = link === "ramp" ? fitFlightRamp(perFlightH, maxRun) : null;
    if (link === "stairs" && !st) continue;
    if (link === "ramp" && !rp) continue;

    const run = st ? st.run : rp!.run;
    const xStart = xW1;
    const xEnd = xW1 + run;
    const eastLandX0 = xEnd;
    const eastLandX1 = Math.min(xE1, xEnd + LANDING_SIZE);

    const flights: Flight[] = [];
    const landings: Landing[] = [];
    const waypointsUp: Pt[] = [];
    const waypointsUpZ: number[] = [];
    const flightIndices: [number, number][] = [];

    // Ground/lower entry landing (for upper floor transition, a shared west hub landing connects slab doorway to Lane A)
    if (fromFloor === 1) {
      landings.push({
        id: `t${fromFloor}_hub`,
        x0: xW0,
        x1: xW1,
        y0: yA0,
        y1: yB1,
        z: z0,
        thickness: SLAB_THICK,
        openings: [
          { edge: "north", a: xW0, b: xW1 }, // opens onto Floor 1 slab
          { edge: "east", a: ycA - laneHalf, b: ycA + laneHalf }, // opens into first +x flight up to Floor 2
          { edge: "east", a: ycB - laneHalf, b: ycB + laneHalf }, // opens into last -x flight from Floor 0
        ],
      });
    }

    const pushPt = (p: Pt, z: number) => {
      waypointsUp.push(p);
      waypointsUpZ.push(z);
    };

    const xcW = (xW0 + xW1) / 2;
    const xcE = (eastLandX0 + eastLandX1) / 2;

    if (fromFloor === 1) {
      // Enter from Floor 1 doorway (xW0..xW1, yB1) -> walk down to Lane A -> face +x
      pushPt({ x: xcW, y: yB1 }, z0);
      pushPt({ x: xcW, y: ycB }, z0);
      pushPt({ x: xcW, y: ycA }, z0);
    }

    for (let i = 0; i < k; i++) {
      const fz0 = z0 + i * perFlightH;
      const fz1 = i === k - 1 ? z1 : z0 + (i + 1) * perFlightH;
      const goingEast = i % 2 === 0;
      const yc = goingEast ? ycA : ycB;
      const xs = goingEast ? xStart : xEnd;
      const xe = goingEast ? xEnd : xStart;

      flights.push({
        id: `f${fromFloor}_${toFloor}_${i}`,
        fromZ: fz0,
        toZ: fz1,
        dir: goingEast ? "+x" : "-x",
        xs,
        ys: yc,
        xe,
        ye: yc,
        laneHalf,
        link,
        steps: st ? { n: st.n, rise: st.rise, tread: st.tread } : undefined,
        slopeDeg: rp ? rp.slopeDeg : undefined,
        thickness: STEP_THICK,
      });

      const i0 = waypointsUp.length;
      pushPt({ x: xs, y: yc }, fz0);
      pushPt({ x: xe, y: yc }, fz1);
      flightIndices.push([i0, i0 + 1]);

      if (goingEast) {
        // East U-turn landing from Lane A -> Lane B at fz1
        landings.push({
          id: `t${fromFloor}_e${i}`,
          x0: eastLandX0,
          x1: eastLandX1,
          y0: yA0,
          y1: yB1,
          z: fz1,
          thickness: SLAB_THICK,
          openings: [
            { edge: "west", a: ycA - laneHalf, b: ycA + laneHalf },
            { edge: "west", a: ycB - laneHalf, b: ycB + laneHalf },
          ],
        });
        pushPt({ x: xcE, y: ycA }, fz1);
        pushPt({ x: xcE, y: ycB }, fz1);
      } else if (i < k - 1) {
        // West U-turn landing from Lane B -> Lane A at fz1
        landings.push({
          id: `t${fromFloor}_w${i}`,
          x0: xW0,
          x1: xW1,
          y0: yA0,
          y1: yB1,
          z: fz1,
          thickness: SLAB_THICK,
          openings: [
            { edge: "east", a: ycA - laneHalf, b: ycA + laneHalf },
            { edge: "east", a: ycB - laneHalf, b: ycB + laneHalf },
          ],
        });
        pushPt({ x: xcW, y: ycB }, fz1);
        pushPt({ x: xcW, y: ycA }, fz1);
      } else {
        // Top arrival landing at West Lane B, opening north onto target slab.
        // If another switchback continues upward from Floor 1, t1_hub covers this entire West landing at z1.
        if (!hasUpperContinuation) {
          landings.push({
            id: `t${fromFloor}_top`,
            x0: xW0,
            x1: xW1,
            y0: ycB - laneHalf,
            y1: yB1,
            z: fz1,
            thickness: SLAB_THICK,
            openings: [
              { edge: "east", a: ycB - laneHalf, b: ycB + laneHalf },
              { edge: "north", a: xW0, b: xW1 },
            ],
          });
        }
        pushPt({ x: xcW, y: ycB }, fz1);
        pushPt({ x: xcW, y: yB1 }, fz1);
      }
    }

    const entryPt = fromFloor === 0 ? { x: xStart, y: ycA } : { x: xcW, y: yB1 };
    const approachPt = fromFloor === 0 ? { x: xStart - 1.1, y: ycA } : { x: xcW, y: yB1 + 0.85 };
    const exitPt = { x: xcW, y: yB1 };
    const departPt = { x: xcW, y: yB1 + 0.85 };

    return {
      fromFloor,
      toFloor,
      link,
      flights,
      landings,
      approachPt,
      entryPt,
      exitPt,
      departPt,
      waypointsUp,
      waypointsUpZ,
      flightIndices,
    };
  }
  return null;
}

/** Try building a 2- or 3-floor switchback plan with 4-pillar raised slabs. */
function trySwitchbackPlan(specs: FloorSpec[], L: number, W: number, notes: string[]): FloorPlan | null {
  const margin = 0.08;
  // Slightly tighten lane if W is narrow (5.2..5.9 m) so platform retains >= 2.1 m depth
  const laneHalf = W < 5.9 ? 0.78 : LANE_HALF;
  const laneW = 2 * laneHalf;
  const railGap = 0.16;
  const stairW = 2 * laneW + railGap;
  const yA0 = -W / 2 + margin;
  const ycA = yA0 + laneHalf;
  const ycB = yA0 + laneW + railGap + laneHalf;
  const yB1 = yA0 + stairW;

  const slabY0 = yB1;
  const maxSlabW = W / 2 - margin - slabY0;
  if (maxSlabW < DEPTH_MIN - 0.1) return null;

  const xW0 = margin;
  const xW1 = margin + LANDING_SIZE;
  const xE1 = L - margin;
  const xE0 = L - margin - LANDING_SIZE;
  if (xE0 - xW1 < 1.5) return null;
  const maxSlabL = xE1 - xW0;

  const transitions: Transition[] = [];
  const slabs: Slab[] = [];
  const pillars: Pillar[] = [];
  const heights = specs.map((s) => s.height_m);

  let prevZ = 0;
  for (let i = 0; i < specs.length; i++) {
    const z = specs[i].height_m;
    const tr = buildSwitchbackTransition(
      i as 0 | 1,
      (i + 1) as 1 | 2,
      prevZ,
      z,
      specs[i].link,
      i === 0 && specs.length === 2,
      xW0,
      xW1,
      xE0,
      xE1,
      yA0,
      ycA,
      ycB,
      yB1,
      laneHalf,
    );
    if (!tr) return null;
    transitions.push(tr);

    const floorNum = (i + 1) as 1 | 2;
    const fLabel = floorNum === 1 ? "2nd floor" : "3rd floor";
    const slabLen = applySlabDim(specs[i].length_m, Math.min(2.4, maxSlabL), maxSlabL, `${fLabel} length`, notes);
    const slabWid = applySlabDim(specs[i].width_m, Math.min(2.0, maxSlabW), maxSlabW, `${fLabel} width`, notes);
    const slabX1 = xW0 + slabLen;
    const slabY1 = slabY0 + slabWid;
    const openings: EdgeOpening[] = [{ edge: "south", a: xW0, b: xW1 }];
    slabs.push({
      floor: floorNum,
      x0: xW0,
      x1: slabX1,
      y0: slabY0,
      y1: slabY1,
      z,
      thickness: SLAB_THICK,
      walkableBelow: z - prevZ - SLAB_THICK >= MIN_HEADROOM,
      openings,
    });
    const newPillars = make4Pillars(`p${floorNum}`, xW0, slabX1, slabY0, slabY1, prevZ, z - SLAB_THICK);
    // If 3rd floor overhangs 2nd floor, overhanging pillars extend down to ground (z0 = 0)
    if (floorNum === 2 && slabs[0]) {
      const s1 = slabs[0];
      for (const p of newPillars) {
        if (p.x + p.hx > s1.x1 - 0.02 || p.y + p.hy > s1.y1 - 0.02) p.z0 = 0;
      }
    }
    pillars.push(...newPillars);
    prevZ = z;
  }

  return {
    style: "switchback",
    slabs,
    pillars,
    transitions,
    heights,
    laneHalf,
  };
}

/** Plan 1 or 2 elevated floors (2 or 3 total levels) into a room of length L and width W. */
export function planFloors(specs: FloorSpec[], L: number, W: number, yc: number): FloorFit {
  const notes: string[] = [];
  if (specs.length === 0) return { plan: null, notes };

  // Normalize heights; for 3 floors, ensure floor 1->2 transition stacks cleanly (>= MIN_HEADROOM when stacked)
  const working = specs.map((s) => ({ ...s }));
  if (working.length === 2 && working[0].height_m < 1.8) {
    notes.push(`Raised 2nd floor from ${working[0].height_m} m to 1.80 m so the 3rd floor stairs and ground floor have full headroom.`);
    const gap2 = working[1].height_m - working[0].height_m;
    working[0].height_m = 1.8;
    working[1].height_m = Math.round((1.8 + Math.max(1.8, gap2)) * 100) / 100;
  }

  // Try exact requested heights first
  let dimNotes: string[] = [];
  const attempt = (cand: FloorSpec[]): FloorPlan | null => {
    const localNotes: string[] = [];
    let res: FloorPlan | null = null;
    if (cand.length === 1) {
      const s = cand[0];
      if (s.height_m <= 0.96 + 1e-9) res = tryStraightPlan(s, L, W, yc, localNotes);
      if (!res && s.height_m <= 2.35) {
        localNotes.length = 0;
        res = tryLTurnPlan(s, L, W, localNotes);
      }
      if (!res) {
        localNotes.length = 0;
        res = trySwitchbackPlan(cand, L, W, localNotes);
      }
      if (!res) {
        localNotes.length = 0;
        res = tryLTurnPlan(s, L, W, localNotes);
      }
    } else {
      res = trySwitchbackPlan(cand, L, W, localNotes);
    }
    if (res) dimNotes = localNotes;
    return res;
  };

  let plan = attempt(working);
  if (!plan) {
    // Lower heights gradually until it fits, or drop 3rd floor if impossible
    const cur = working.map((s) => ({ ...s }));
    let lowered = false;
    for (let iter = 0; iter < 60 && !plan; iter++) {
      // Reduce the tallest gap by 0.1 m
      const g0 = cur[0].height_m;
      const g1 = cur.length === 2 ? cur[1].height_m - cur[0].height_m : 0;
      if (cur.length === 2 && g1 >= g0 && g1 > 1.85) {
        cur[1].height_m = Math.round((cur[1].height_m - 0.1) * 100) / 100;
        lowered = true;
      } else if (g0 > (cur.length === 2 ? 1.85 : 0.25)) {
        const delta = Math.min(0.1, g0 - 0.2);
        cur[0].height_m = Math.round((cur[0].height_m - delta) * 100) / 100;
        if (cur.length === 2) cur[1].height_m = Math.round((cur[1].height_m - delta) * 100) / 100;
        lowered = true;
      } else break;
      plan = attempt(cur);
    }
    if (!plan && cur.length === 2) {
      // Try as 2-floor if 3 floors didn't fit
      const single = [{ ...cur[0] }];
      for (let iter = 0; iter < 40 && !plan; iter++) {
        plan = attempt(single);
        if (!plan && single[0].height_m > 0.25) single[0].height_m = Math.round((single[0].height_m - 0.1) * 100) / 100;
        else break;
      }
      if (plan) notes.push(`This ${W} by ${L} m room is too compact for 3 floors: built with 2 floors (${plan.heights[0]} m up).`);
    } else if (plan && lowered) {
      notes.push(`Adjusted floor height to ${plan.heights.map((h) => h + " m").join(" and ")} so the stairs fit in this ${W} by ${L} m room.`);
    }
  }

  if (!plan) {
    notes.push(`This ${W} by ${L} m room is too small for the requested raised floor and stairs: built as a single ground floor.`);
  } else {
    notes.push(...dimNotes);
  }
  return { plan, notes };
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

export const PLACE_LABEL: Record<FloorPlace, string> = {
  ground: "Ground floor",
  link: "On the stairs or ramp",
  second: "Second floor",
  third: "Third floor",
};
