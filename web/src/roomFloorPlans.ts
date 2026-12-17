// Straight and L-turn planners plus top-level planFloors() orchestrator.
import type { FloorSpec } from "./roomSpec.ts";
import {
  DEPTH_MIN,
  LANE_HALF,
  MIN_HEADROOM,
  SLAB_THICK,
  STEP_THICK,
  type Flight,
  type FloorFit,
  type FloorPlan,
  type Landing,
  type Slab,
  type Transition,
} from "./roomFloorTypes.ts";
import { applySlabDim, fitFlightRamp, fitFlightStairs, make4Pillars, trySwitchbackPlan } from "./roomFloorSwitchback.ts";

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
