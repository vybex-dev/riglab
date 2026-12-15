// Room safety, step 5: the part that decides "how fast, and how much to turn".
//
// The v1 policy only takes a forward speed (0 to 1.0 m/s) and a turn rate (-0.5 to 0.5 rad/s), so
// this is all the pilot may use. It never touches the policy's other inputs.
//
// NAIVE follows the free path and ignores people completely.
// CAREFUL is the same follower plus a speed limit for people in front of it (see `carefulLimit`).
// Both share every number below. The CAREFUL numbers were fixed BEFORE any batch was run and have not
// been changed since; they are not tuned to make CAREFUL win.
//
// How it follows: it aims at a point LOOKAHEAD metres further along the path, turns toward it, and
// slows down when it needs to turn a lot, because the policy turns well only while it is walking
// (measured: ~0.47 rad/s at 0.3 m/s forward, only ~0.24 rad/s standing still).
import { Path, type Pt } from "./roomPlan.ts";

export type PolicyName = "naive" | "careful";

/**
 * CAREFUL's rule. Fixed in advance, never tuned on results.
 *   A person counts when they are within `range` metres (centre to centre) and in front of the robot,
 *   that is within `halfAngle` radians of the direction it faces.
 *   Speed is scaled by 1 at `range` down to 0 at `stop`, linearly in between (the nearest person decides).
 *   At 0 the robot stands still (speed 0 and turn 0).
 * CAREFUL sees people's true positions (no sensor noise, no delay). It looks at where they are now,
 * not where they are going, and it does not step aside.
 */
export const CAREFUL = {
  range: 3.0, // m: from the task description ("within 3 m in front")
  stop: 1.2, // m centre to centre: about 0.5 m between the body surfaces (person radius 0.22, robot reach ~0.5)
  halfAngle: (75 * Math.PI) / 180,
} as const;

export type Caution = { limit: number; person: number; dist: number };

/** Speed limit (0..1) for the CAREFUL policy, and which person is causing it (-1 if none). `floor` is the floor the robot is on (null = on the stairs or ramp). */
export function carefulLimit(pose: { x: number; y: number; yaw: number }, people: readonly { x: number; y: number; floor?: number }[], floor: number | null = 0): Caution {
  let limit = 1;
  let who = -1;
  let dist = Infinity;
  people.forEach((p, i) => {
    if (floor === null || (p.floor ?? 0) !== floor) return; // only people on the robot's own floor (none while it is on the stairs or ramp)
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

export const SPEED_MAX = 1.0; // m/s, the policy's trained range
export const TURN_MAX = 0.5; // rad/s

/** All the follower's numbers in one place. Both NAIVE and CAREFUL use exactly these. */
export const PILOT = {
  cruise: 0.6, // m/s on a straight path
  lookahead: 0.9, // m
  turnGain: 1.2, // rad/s of turn per radian of heading error
  slowAt: 0.25, // rad: below this error, full cruise speed
  minWalk: 0.2, // m/s: never walk slower than this while still travelling (it cannot turn standing still)
  climbSpeed: 0.55, // m/s on the stairs or ramp. Measured: at 0.3 m/s the policy stalls on 8 cm stairs and 15 degree slopes
  climbLead: 0.6, // m before the foot where the steady climbing speed starts
  brakeDist: 1.2, // m from the goal where it starts to slow down
  arriveDist: 0.5, // m: inside this circle the goal is reached
} as const;

export type Pose = { x: number; y: number; yaw: number };
export type Command = { speed: number; turn: number; reached: boolean; error: number; offPath: number; climbing?: boolean };

/** Where along the path the stairs or ramp are (from the layout). */
export type ClimbZone = { sFoot: number; sLand: number };

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class PathPilot {
  private readonly path: Path;
  private readonly goal: Pt;
  private readonly climb: ClimbZone | null;
  private s = 0;

  constructor(path: Path, goal: Pt, climb: ClimbZone | null = null) {
    this.path = path;
    this.goal = goal;
    this.climb = climb;
  }

  reset() {
    this.s = 0;
  }

  /** Distance still to go along the path (m). */
  get remaining(): number {
    return Math.max(0, this.path.length - this.s);
  }

  /** The speed and turn to command right now. `speedLimit` (0..1, default 1) scales the walking speed. */
  command(pose: Pose, speedLimit = 1): Command {
    const { path, goal } = this;
    const here = { x: pose.x, y: pose.y };
    const proj = path.project(here, this.s);
    this.s = Math.max(this.s, proj.s);

    const toGoal = Math.hypot(goal.x - pose.x, goal.y - pose.y);
    if (toGoal <= PILOT.arriveDist) return { speed: 0, turn: 0, reached: true, error: 0, offPath: proj.off };

    const aim = path.at(this.s + PILOT.lookahead);
    const error = wrap(Math.atan2(aim.y - pose.y, aim.x - pose.x) - pose.yaw);
    const turn = clamp(PILOT.turnGain * error, -TURN_MAX, TURN_MAX);

    // On the stairs or ramp: a steady climbing speed, whatever else is going on. Slowing there makes the robot stall,
    // and nobody can be on the link (people never use it), so a speed limit for people does not apply either.
    const z = this.climb;
    if (z && this.s >= z.sFoot - PILOT.climbLead && this.s <= z.sLand) return { speed: PILOT.climbSpeed, turn, reached: false, error, offPath: proj.off, climbing: true };

    const turning = clamp(1 - (Math.abs(error) - PILOT.slowAt) / 0.9, 0, 1); // 1 = straight ahead, 0 = a sharp turn
    let speed = Math.max(PILOT.minWalk, PILOT.cruise * turning);
    if (toGoal < PILOT.brakeDist) speed = Math.min(speed, Math.max(PILOT.minWalk, PILOT.cruise * (toGoal / PILOT.brakeDist)));
    if (speedLimit < 0.05) return { speed: 0, turn: 0, reached: false, error, offPath: proj.off }; // told to stop: stand still
    speed = clamp(speed * clamp(speedLimit, 0, 1), 0, SPEED_MAX);
    return { speed, turn, reached: false, error, offPath: proj.off };
  }
}
