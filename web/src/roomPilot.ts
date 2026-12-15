// Room safety, step 5: the part that decides "how fast, and how much to turn".
//
// NAIVE follows the free path and ignores people completely.
// CAREFUL is the same follower plus a speed limit for people in front of it (see `carefulLimit`).
// On stair/ramp flights (ascending or descending), both pilots maintain steady `climbSpeed` (0.55 m/s)
// when aligned, and slow down smoothly to turn on flat mid-landings.
import { Path, type Pt } from "./roomPlan.ts";

export type PolicyName = "naive" | "careful";

export const CAREFUL = {
  range: 3.0,
  stop: 1.2,
  halfAngle: (75 * Math.PI) / 180,
} as const;

export type Caution = { limit: number; person: number; dist: number };

/** Speed limit (0..1) for the CAREFUL policy, and which person is causing it (-1 if none). `floor` is the floor the robot is on (null = on the stairs or ramp). */
export function carefulLimit(pose: { x: number; y: number; yaw: number }, people: readonly { x: number; y: number; floor?: number }[], floor: number | null = 0): Caution {
  let limit = 1;
  let who = -1;
  let dist = Infinity;
  people.forEach((p, i) => {
    if (floor === null || (p.floor ?? 0) !== floor) return;
    const dx = p.x - pose.x;
    const dy = p.y - pose.y;
    const d = Math.hypot(dx, dy);
    if (d > CAREFUL.range) return;
    const bearing = Math.abs(Math.atan2(Math.sin(Math.atan2(dy, dx) - pose.yaw), Math.cos(Math.atan2(dy, dx) - pose.yaw)));
    if (bearing > CAREFUL.halfAngle) return;
    const f = Math.min(1, Math.max(0, (d - CAREFUL.stop) / (CAREFUL.range - CAREFUL.stop)));
    if (who < 0 || f < limit) {
      limit = f;
      who = i;
      dist = d;
    }
  });
  return { limit, person: who, dist };
}

export const SPEED_MAX = 1.0;
export const TURN_MAX = 0.5;

export const PILOT = {
  cruise: 0.6,
  lookahead: 0.9,
  turnGain: 1.2,
  slowAt: 0.25,
  minWalk: 0.22,
  climbSpeed: 0.55,
  climbLead: 0.6,
  brakeDist: 1.2,
  arriveDist: 0.5,
} as const;

export type Pose = { x: number; y: number; yaw: number };
export type Command = { speed: number; turn: number; reached: boolean; error: number; offPath: number; climbing?: boolean };

/** Where along the path one stair/ramp flight runs. */
export type ClimbZone = { sFoot: number; sTop?: number; sLand: number };

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class PathPilot {
  private readonly path: Path;
  private readonly goal: Pt;
  private readonly climbs: ClimbZone[];
  private s = 0;

  constructor(path: Path, goal: Pt, climbs: ClimbZone[] | ClimbZone | null = null) {
    this.path = path;
    this.goal = goal;
    this.climbs = Array.isArray(climbs) ? climbs : climbs ? [climbs] : [];
  }

  reset() {
    this.s = 0;
  }

  get remaining(): number {
    return Math.max(0, this.path.length - this.s);
  }

  command(pose: Pose, speedLimit = 1): Command {
    const { path, goal } = this;
    const here = { x: pose.x, y: pose.y };
    const proj = path.project(here, this.s);
    this.s = Math.max(this.s, proj.s);

    const toGoal = Math.hypot(goal.x - pose.x, goal.y - pose.y);
    // Must be near the end of the path so walking below an upper-floor goal never triggers early arrival!
    if (this.s >= Math.max(0, path.length - 1.5) && toGoal <= PILOT.arriveDist) {
      return { speed: 0, turn: 0, reached: true, error: 0, offPath: proj.off };
    }

    const aim = path.at(this.s + PILOT.lookahead);
    const error = wrap(Math.atan2(aim.y - pose.y, aim.x - pose.x) - pose.yaw);
    const turn = clamp(PILOT.turnGain * error, -TURN_MAX, TURN_MAX);

    const onFlight = this.climbs.some((z) => this.s >= z.sFoot - PILOT.climbLead && this.s <= (z.sTop ?? z.sLand) + 0.25);
    if (onFlight && Math.abs(error) < 0.45) {
      return { speed: PILOT.climbSpeed, turn, reached: false, error, offPath: proj.off, climbing: true };
    }

    const turning = clamp(1 - (Math.abs(error) - PILOT.slowAt) / 0.9, 0, 1);
    let speed = Math.max(PILOT.minWalk, PILOT.cruise * turning);
    if (this.s >= Math.max(0, path.length - 2.0) && toGoal < PILOT.brakeDist) {
      speed = Math.min(speed, Math.max(PILOT.minWalk, PILOT.cruise * (toGoal / PILOT.brakeDist)));
    }
    if (speedLimit < 0.05) return { speed: 0, turn: 0, reached: false, error, offPath: proj.off };
    speed = clamp(speed * clamp(speedLimit, 0, 1), 0, SPEED_MAX);
    return { speed, turn, reached: false, error, offPath: proj.off, climbing: onFlight };
  }
}
