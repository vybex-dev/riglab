// Room safety, step 5: the part that decides "how fast, and how much to turn".
//
// The v1 policy only takes a forward speed (0 to 1.0 m/s) and a turn rate (-0.5 to 0.5 rad/s), so
// this is all the pilot may use. It never touches the policy's other inputs.
//
// NAIVE follows the free path and ignores people completely. (CAREFUL arrives in stage 2 as the same
// follower plus a speed limit for people in front of it; both share every number below.)
//
// How it follows: it aims at a point LOOKAHEAD metres further along the path, turns toward it, and
// slows down when it needs to turn a lot, because the policy turns well only while it is walking
// (measured: ~0.47 rad/s at 0.3 m/s forward, only ~0.24 rad/s standing still).
import { Path, type Pt } from "./roomPlan.ts";

export const SPEED_MAX = 1.0; // m/s, the policy's trained range
export const TURN_MAX = 0.5; // rad/s

/** All the follower's numbers in one place. Both NAIVE and CAREFUL use exactly these. */
export const PILOT = {
  cruise: 0.6, // m/s on a straight path
  lookahead: 0.9, // m
  turnGain: 1.2, // rad/s of turn per radian of heading error
  slowAt: 0.25, // rad: below this error, full cruise speed
  minWalk: 0.2, // m/s: never walk slower than this while still travelling (it cannot turn standing still)
  brakeDist: 1.2, // m from the goal where it starts to slow down
  arriveDist: 0.5, // m: inside this circle the goal is reached
} as const;

export type Pose = { x: number; y: number; yaw: number };
export type Command = { speed: number; turn: number; reached: boolean; error: number; offPath: number };

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class PathPilot {
  private readonly path: Path;
  private readonly goal: Pt;
  private s = 0;

  constructor(path: Path, goal: Pt) {
    this.path = path;
    this.goal = goal;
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

    const turning = clamp(1 - (Math.abs(error) - PILOT.slowAt) / 0.9, 0, 1); // 1 = straight ahead, 0 = a sharp turn
    let speed = Math.max(PILOT.minWalk, PILOT.cruise * turning);
    if (toGoal < PILOT.brakeDist) speed = Math.min(speed, Math.max(PILOT.minWalk, PILOT.cruise * (toGoal / PILOT.brakeDist)));
    speed = clamp(speed * clamp(speedLimit, 0, 1), 0, SPEED_MAX);
    return { speed, turn, reached: false, error, offPath: proj.off };
  }
}
