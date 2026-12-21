// Custom designs: steer around tall boxes with the Room safety planner and path follower.
import type { Block } from "./course.ts";
import { PathPilot } from "./roomPilot.ts";
import { NavGrid, Path, planCells, smoothPath } from "./roomPlan.ts";

/** Too tall to step on (or marked so by the AI), and not overhead. */
export const isObstacle = (b: Block) => (b.avoid >= 0.5 || b.height > 0.4) && b.z < 1.2;

/** null when there is nothing to avoid, or no free way through (the robot then walks straight). */
export function designPilot(blocks: Block[], goalX: number): PathPilot | null {
  const rects = blocks.filter(isObstacle).map((b) => ({ x: b.x + b.length / 2 + 1, y: b.y, hx: b.length / 2, hy: b.width / 2 }));
  if (!rects.length) return null;
  const grid = new NavGrid(goalX + 3, 6, rects); // the grid starts 1 m behind the robot
  const from = { x: 1, y: 0 };
  const to = { x: goalX + 2, y: 0 }; // past the finish line, so the robot does not stop short
  for (const hard of [0.45, 0.35]) {
    const cells = planCells(grid, from, to, { hard, soft: hard + 0.3, softWeight: 3 });
    if (cells) return new PathPilot(new Path(smoothPath(grid, cells, hard)), to);
  }
  return null;
}

/** Speed and turn rate for the robot's current pose (MuJoCo qpos). */
export function steer(pilot: PathPilot, q: ArrayLike<number>) {
  const yaw = Math.atan2(2 * (q[3] * q[6] + q[4] * q[5]), 1 - 2 * (q[5] * q[5] + q[6] * q[6]));
  return pilot.command({ x: q[0] + 1, y: q[1], yaw });
}
