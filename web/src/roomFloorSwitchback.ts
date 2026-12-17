// Shared flight/pillar/slab sizing helpers and 180-degree switchback multi-floor planner.
import type { Pt } from "./roomPlan.ts";
import type { FloorSpec } from "./roomSpec.ts";
import {
  DEPTH_MIN,
  LANDING_SIZE,
  LANE_HALF,
  MAX_RAMP_DEG,
  MAX_RISE,
  MIN_FLIGHT_HEADROOM,
  MIN_HEADROOM,
  MIN_TREAD,
  PILLAR_HALF,
  RAMP_DEG,
  SLAB_THICK,
  STAIR_TREAD,
  STEP_THICK,
  TARGET_RISE,
  type EdgeOpening,
  type Flight,
  type FloorPlan,
  type Landing,
  type Pillar,
  type Slab,
  type Transition,
} from "./roomFloorTypes.ts";

/** Compute step count & tread (between MIN_TREAD and STAIR_TREAD) to fit `dZ` into `maxRun`. Returns null if impossible. */
export function fitFlightStairs(dZ: number, maxRun: number): { n: number; rise: number; tread: number; run: number } | null {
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

export function fitFlightRamp(dZ: number, maxRun: number): { slopeDeg: number; run: number } | null {
  const minRun = dZ / Math.tan((MAX_RAMP_DEG * Math.PI) / 180);
  if (minRun > maxRun + 1e-9) return null;
  const idealRun = dZ / Math.tan((RAMP_DEG * Math.PI) / 180);
  const run = Math.min(maxRun, idealRun);
  const slopeDeg = (Math.atan2(dZ, run) * 180) / Math.PI;
  return { slopeDeg, run };
}

export function make4Pillars(prefix: string, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Pillar[] {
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

export function applySlabDim(req: number | null | undefined, minDim: number, maxDim: number, label: string, notes: string[]): number {
  if (req === null || req === undefined || !Number.isFinite(req)) return maxDim;
  const clamped = Math.min(maxDim, Math.max(minDim, Math.round(req * 100) / 100));
  if (Math.abs(clamped - req) > 1e-4) {
    notes.push(`${label} ${req} m adjusted to ${clamped.toFixed(2)} m (fits ${minDim.toFixed(1)} to ${maxDim.toFixed(2)} m here).`);
  }
  return clamped;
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
export function trySwitchbackPlan(specs: FloorSpec[], L: number, W: number, notes: string[]): FloorPlan | null {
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
