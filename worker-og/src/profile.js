// Side-view outline of the ground a share link describes. It is an illustration of the link's
// numbers (heights, depths, slope, bump size), not the physics mesh: bumps use a small seeded
// generator here, so the same link always draws the same card but not the exact simulator bumps.
// Pure functions, no DOM, no network: Node tests them directly.
import { MOUNTAIN_HEIGHT_M } from "../../web/src/challenge.ts";

const LEAD_IN_M = 1.0; // the simulator starts the robot on flat ground before the first piece
const FLAT_RUN_M = 4;
const SLOPE_RUN_M = 4;

/** Small seeded generator (mulberry32). */
function rng(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A cleaned challenge as the same piece list a course uses, so one drawing routine does both. */
export function piecesFromChallenge(c) {
  switch (c.ground) {
    case "stairs":
      return [{ type: "stairs", direction: c.direction, rise_cm: c.rise_cm, tread_cm: c.tread_cm, steps: c.steps }];
    case "slope":
      return [{ type: "slope", direction: c.direction, run_m: SLOPE_RUN_M, slope_deg: c.slope_deg }];
    case "mountain":
      return [{ type: "mountain", slope_deg: c.slope_deg, rough_cm: c.rough_cm }];
    case "rough":
      return [{ type: "rough", length_m: FLAT_RUN_M, rough_cm: c.rough_cm }];
    default:
      return [{ type: "flat", length_m: FLAT_RUN_M }];
  }
}

/** Ground outline as [x, y] points in metres, y up, starting at (0, 0). */
export function profilePoints(pieces, seed) {
  const rand = rng(seed);
  const pts = [[0, 0]];
  let x = 0;
  let y = 0;
  const to = (nx, ny) => {
    x = nx;
    y = ny;
    pts.push([x, y]);
  };
  const bumpy = (run, rise, amp) => {
    const n = Math.max(1, Math.round(run / 0.12));
    const y0 = y;
    const x0 = x;
    for (let i = 1; i <= n; i++) to(x0 + (run * i) / n, y0 + (rise * i) / n + (i === n ? 0 : (rand() - 0.5) * 2 * amp));
  };
  to(LEAD_IN_M, 0);
  for (const p of pieces) {
    if (p.type === "flat") to(x + p.length_m, y);
    else if (p.type === "stairs") {
      const sign = p.direction === "down" ? -1 : 1;
      for (let i = 0; i < p.steps; i++) {
        to(x, y + (sign * p.rise_cm) / 100);
        to(x + p.tread_cm / 100, y);
      }
    } else if (p.type === "slope") {
      const sign = p.direction === "down" ? -1 : 1;
      to(x + p.run_m, y + sign * p.run_m * Math.tan((p.slope_deg * Math.PI) / 180));
    } else if (p.type === "mountain") {
      const t = Math.tan((Math.max(p.slope_deg, 1) * Math.PI) / 180);
      const rise = MOUNTAIN_HEIGHT_M;
      bumpy(rise / t, rise, p.rough_cm / 100);
    } else if (p.type === "rough") bumpy(p.length_m, 0, p.rough_cm / 100);
  }
  to(x + 0.5, y); // a short flat landing so the outline does not stop mid-air
  return pts;
}

/**
 * Fit the outline into a box: one scale for both axes (so a 5 cm step looks like 5 cm next to a
 * 1.2 m robot), ground filled to the bottom, robot standing at the start.
 */
export function fitProfile(points, box) {
  const robotH = 1.2;
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const spanX = Math.max(...xs) - Math.min(...xs) + 0.4;
  const topY = Math.max(robotH, Math.max(...ys) + 0.2);
  const botY = Math.min(0, ...ys) - 0.15;
  const scale = Math.min((box.w - 2 * box.pad) / spanX, (box.h - 2 * box.pad) / (topY - botY));
  const sx = (v) => box.pad + 0.2 * scale + v * scale;
  const sy = (v) => box.pad + (topY - v) * scale;
  const line = points.map(([px, py], i) => `${i ? "L" : "M"}${sx(px).toFixed(1)} ${sy(py).toFixed(1)}`).join(" ");
  const floor = box.h - box.pad / 2;
  const first = points[0];
  const last = points[points.length - 1];
  const fill = `${line} L${sx(last[0]).toFixed(1)} ${floor} L${sx(first[0]).toFixed(1)} ${floor} Z`;
  // The robot: 1.2 m tall, ~0.3 m wide torso, standing at x = 0.55 m on the lead-in.
  const rx = sx(0.55);
  const rBase = sy(0);
  const robot = {
    x: rx,
    base: rBase,
    height: robotH * scale,
    width: 0.3 * scale,
    head: 0.11 * scale,
  };
  return { line, fill, robot, scale };
}
