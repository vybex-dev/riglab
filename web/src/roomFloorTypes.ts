// Constants and types for raised 2nd and 3rd floor slabs, pillars, landings, and stair/ramp flights.
import type { Pt } from "./roomPlan.ts";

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

export const PLACE_LABEL: Record<FloorPlace, string> = {
  ground: "Ground floor",
  link: "On the stairs or ramp",
  second: "Second floor",
  third: "Third floor",
};

/** Step count for a vertical span dZ using risers in [0.05, MAX_RISE]. */
export function stairStepsFor(dZ: number): { n: number; rise: number } {
  const minN = Math.ceil(dZ / MAX_RISE - 1e-9);
  const targetN = Math.round(dZ / TARGET_RISE);
  const n = Math.max(1, Math.max(minN, targetN));
  return { n, rise: dZ / n };
}
