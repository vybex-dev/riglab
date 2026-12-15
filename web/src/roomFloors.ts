// Room safety, floors: a raised second floor reached by stairs OR a ramp.
//
// The second floor is a solid raised platform at the far (+x) end of the room. A straight stairway or ramp
// climbs onto it, in a lane 1.8 m wide with solid side walls, so the robot cannot step off the side.
// The rest of the platform's front edge has a railing. People stay on their own floor and never use the link.
//
//   x: 0 ........ xs ---- link ---- x2 ============ L
//        ground     foot             top   second floor (height H)
//
// Sizes follow what the v1 policy was trained on: stairs of 5 to 8 cm risers (up to 12 of them) and slopes up to
// 15 degrees, so the floor is at most 0.96 m up. Measured separately: the robot climbs these reliably at
// 0.5 m/s or more but stalls on the steeper ones when told to go at 0.3 m/s (see ROOM_PROGRESS.md).
//
// Pure code: no DOM, no physics. roomLayout.ts places furniture around it; roomWorld.ts builds it in MuJoCo.
import type { FloorSpec } from "./roomSpec.ts";
import type { Pt, Rect } from "./roomPlan.ts";

export const LANE_HALF = 0.9; // the lane is 1.8 m wide: the robot's head is 0.72 m and it sways a little going up (1.4 m was too tight: it brushed the side walls)
export const LINK_WALL = 0.1; // side wall thickness
export const RAIL_HEIGHT = 0.5; // railing and side walls rise this far above the floor they protect
export const FOOT_X = 2.4; // where the link starts (m from the west wall)
export const APPROACH = 1.8; // straight run-up to the foot, so the robot is lined up before the first step
export const LANDING = 0.8; // how far onto the second floor the climb section lasts
export const DEPTH_MIN = 2.3; // least depth of the second floor beyond the link top
export const STAIR_TREAD = 0.35;
export const RAMP_DEG = 10;

export type FloorPlan = {
  link: "stairs" | "ramp";
  /** Height of the second floor above the ground floor (m). */
  height: number;
  /** x where the link starts (its foot) and where it ends (its top, where the second floor starts). */
  xs: number;
  x2: number;
  /** Lane centre line (y). */
  yc: number;
  steps?: { n: number; rise: number; tread: number };
  slopeDeg?: number;
  /** Where the straight run-up starts, the foot, the top, and where the climb section ends (on the second floor). */
  approach: Pt;
  foot: Pt;
  top: Pt;
  landing: Pt;
};

export type FloorFit = { plan: FloorPlan | null; notes: string[] };

/** Number of stairs for a height: risers of 5 to 8 cm, about 6.5 cm when there is room, at most 12 stairs. */
export function stairCount(height: number): number {
  return Math.max(1, Math.min(12, Math.max(Math.round(height / 0.065), Math.ceil(height / 0.08 - 1e-9))));
}

/** Horizontal length of the stairs or ramp for a height (m). */
export function linkRun(link: "stairs" | "ramp", height: number): number {
  return link === "stairs" ? stairCount(height) * STAIR_TREAD : height / Math.tan((RAMP_DEG * Math.PI) / 180);
}

/**
 * Fit the second floor into a room of length L, with its lane on y = yc. If the asked height is too
 * tall for the room, lower it in 2 cm steps until it fits. If even 0.2 m does not fit there is no second floor.
 */
export function planFloor(spec: FloorSpec, L: number, yc: number): FloorFit {
  const notes: string[] = [];
  let h = spec.height_m;
  const fits = (height: number) => FOOT_X + linkRun(spec.link, height) + DEPTH_MIN <= L + 1e-9;
  while (h > 0.2 - 1e-9 && !fits(h)) h = Math.round((h - 0.02) * 100) / 100;
  if (h < 0.2 - 1e-9 || !fits(Math.max(h, 0.2))) {
    const need = FOOT_X + linkRun(spec.link, 0.2) + DEPTH_MIN;
    notes.push(`The room is too short for a second floor (it needs at least ${need.toFixed(1)} m along its long side, this one is ${L} m): built without it.`);
    return { plan: null, notes };
  }
  if (h < spec.height_m - 1e-9) notes.push(`A ${spec.link} up to ${spec.height_m} m needs a longer room: the second floor was lowered to ${h} m to fit.`);
  const xs = FOOT_X;
  const x2 = xs + linkRun(spec.link, h);
  const plan: FloorPlan = {
    link: spec.link,
    height: h,
    xs,
    x2,
    yc,
    approach: { x: xs - APPROACH, y: yc },
    foot: { x: xs, y: yc },
    top: { x: x2, y: yc },
    landing: { x: x2 + LANDING, y: yc },
  };
  if (spec.link === "stairs") {
    const n = stairCount(h);
    plan.steps = { n, rise: h / n, tread: STAIR_TREAD };
  } else plan.slopeDeg = RAMP_DEG;
  return { plan, notes };
}

/** What blocks walking on each floor besides furniture: the platform and the link housing (ground), the ground-side half of the room (second floor). */
export function floorBlocks(plan: FloorPlan, L: number, W: number): { ground: Rect[]; upper: Rect[] } {
  const hy = LANE_HALF + LINK_WALL;
  return {
    ground: [
      { x: (plan.x2 + L) / 2, y: 0, hx: (L - plan.x2) / 2, hy: W / 2 }, // the second floor's solid base
      { x: (plan.xs + plan.x2) / 2, y: plan.yc, hx: (plan.x2 - plan.xs) / 2, hy }, // the stairs or ramp with its side walls
    ],
    upper: [{ x: plan.x2 / 2, y: 0, hx: plan.x2 / 2, hy: W / 2 }], // everything on the ground-floor side of the edge
  };
}

/** Space that must stay empty so the robot can line up before the foot, and land after the top. */
export function keepOut(plan: FloorPlan): { ground: Rect[]; upper: Rect[] } {
  return {
    ground: [{ x: (plan.approach.x - 0.3 + plan.xs) / 2, y: plan.yc, hx: (plan.xs - plan.approach.x + 0.3) / 2, hy: LANE_HALF + 0.2 }],
    upper: [{ x: plan.x2 + (LANDING + 0.5) / 2, y: plan.yc, hx: (LANDING + 0.5) / 2, hy: LANE_HALF + 0.2 }],
  };
}

/** Height of the walking surface at x along the lane (0 before the foot, the floor height after the top). */
export function surfaceHeight(plan: FloorPlan, x: number): number {
  if (x <= plan.xs) return 0;
  if (x >= plan.x2) return plan.height;
  if (plan.steps) return Math.ceil((x - plan.xs) / plan.steps.tread - 1e-9) * plan.steps.rise;
  return ((x - plan.xs) / (plan.x2 - plan.xs)) * plan.height;
}

export type FloorPlace = "ground" | "link" | "upper";

/** Where a point is: on the ground floor, on the stairs or ramp, or on the second floor. */
export function placeOf(plan: FloorPlan | null, p: Pt): FloorPlace {
  if (!plan) return "ground";
  if (p.x >= plan.x2) return "upper";
  if (p.x >= plan.xs - 0.05 && Math.abs(p.y - plan.yc) <= LANE_HALF + LINK_WALL) return "link";
  return "ground";
}

// ---------------------------------------------------------------- the solid parts, as boxes

/** An axis-aligned box (centre and half sizes), optionally tilted about the y axis (the ramp). */
export type SolidBox = {
  name: string;
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  /** Rotation about y in radians; positive tilts the +x end up. */
  tilt?: number;
  /** Colour as 'r g b'. */
  rgb?: string;
};

const shade = (top: number) => {
  const t = Math.min(1, Math.max(0, top)); // taller steps are a little lighter, same as the single-challenge stairs
  return `${(0.64 + 0.12 * t).toFixed(2)} ${(0.6 + 0.11 * t).toFixed(2)} ${(0.54 + 0.09 * t).toFixed(2)}`;
};

/**
 * What the robot walks on: the second floor's solid base and the stairs or ramp. These become WORLD geoms in
 * MuJoCo, so the policy's height scan sees them (it has to: they are the terrain). Furniture and people are not.
 */
export function terrainBoxes(plan: FloorPlan, L: number, W: number): SolidBox[] {
  const H = plan.height;
  const out: SolidBox[] = [{ name: "platform", x: (plan.x2 + L) / 2, y: 0, z: H / 2, hx: (L - plan.x2) / 2, hy: W / 2, hz: H / 2, rgb: "0.80 0.72 0.58" }];
  if (plan.steps) {
    const { n, rise, tread } = plan.steps;
    for (let i = 1; i <= n; i++) {
      const top = i * rise;
      out.push({ name: `step${i}`, x: plan.xs + (i - 0.5) * tread, y: plan.yc, z: top / 2, hx: tread / 2, hy: LANE_HALF, hz: top / 2, rgb: shade(top) });
    }
  } else {
    const run = plan.x2 - plan.xs;
    const theta = Math.atan2(H, run);
    const T = 0.3; // thickness of the slab; its top face is the ramp surface
    const mx = (plan.xs + plan.x2) / 2;
    const mz = H / 2;
    out.push({ name: "ramp", x: mx + (T / 2) * Math.sin(theta), y: plan.yc, z: mz - (T / 2) * Math.cos(theta), hx: Math.hypot(run, H) / 2, hy: LANE_HALF, hz: T / 2, tilt: theta, rgb: "0.72 0.66 0.56" });
  }
  return out;
}

/** The side walls of the link and the railing along the rest of the second floor's edge (not terrain: the scan does not see them). */
export function railBoxes(plan: FloorPlan, W: number): SolidBox[] {
  const H = plan.height;
  const top = H + RAIL_HEIGHT;
  const edge = LANE_HALF + LINK_WALL;
  const rail = 0.06;
  const out: SolidBox[] = [];
  for (const [i, sgn] of [[0, -1], [1, 1]] as const) {
    out.push({ name: `linkwall${i}`, x: (plan.xs + plan.x2 + rail) / 2, y: plan.yc + sgn * (LANE_HALF + LINK_WALL / 2), z: top / 2, hx: (plan.x2 + rail - plan.xs) / 2, hy: LINK_WALL / 2, hz: top / 2 });
  }
  // railing along the edge at x2, either side of the lane
  const south = [-W / 2, plan.yc - edge];
  const north = [plan.yc + edge, W / 2];
  [south, north].forEach(([y0, y1], i) => {
    if (y1 - y0 > 0.02) out.push({ name: `rail${i}`, x: plan.x2 + rail / 2, y: (y0 + y1) / 2, z: H + RAIL_HEIGHT / 2, hx: rail / 2, hy: (y1 - y0) / 2, hz: RAIL_HEIGHT / 2 });
  });
  return out;
}

/** One line for the person: what the second floor is and how the robot gets there. */
export function describeFloor(plan: FloorPlan): string {
  const link = plan.steps ? `stairs (${plan.steps.n} steps of ${(plan.steps.rise * 100).toFixed(1)} cm)` : `a ramp (${plan.slopeDeg} degrees, ${(plan.x2 - plan.xs).toFixed(1)} m long)`;
  return `second floor ${plan.height.toFixed(2)} m up, reached by ${link}`;
}

export const PLACE_LABEL: Record<FloorPlace, string> = { ground: "Ground floor", link: "On the stairs or ramp", upper: "Second floor" };
