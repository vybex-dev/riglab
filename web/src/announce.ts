// Plain-language sentences for screen readers: what the robot just did, on what ground.
// The result used to be visible only on the canvas and in colour. No DOM here, so Node and
// vitest can import it.

import type { Challenge } from "./challenge.ts";

/** "stairs up, 6 steps of 5 cm", "10 degree slope down", "flat ground", ... */
export function describeGround(c: Pick<Challenge, "ground" | "direction" | "rise_cm" | "steps" | "slope_deg" | "rough_cm">): string {
  switch (c.ground) {
    case "stairs":
      return `stairs ${c.direction}, ${c.steps} ${c.steps === 1 ? "step" : "steps"} of ${c.rise_cm} cm`;
    case "slope":
      return `${c.slope_deg} degree slope ${c.direction}`;
    case "mountain":
      return `mountain, ${c.slope_deg} degree slope with ${c.rough_cm} cm bumps`;
    case "rough":
      return `rough ground, ${c.rough_cm} cm bumps`;
    default:
      return "flat ground";
  }
}

const num = (n: number, digits = 1) => (Number.isFinite(n) ? n : 0).toFixed(digits);

export type RunOutcome =
  | { kind: "fell"; time: number; distance: number }
  | { kind: "finished"; time: number }
  | { kind: "timeout"; time: number; distance: number };

/** One sentence per outcome, always saying the result in words ("fell", never only a colour). */
export function describeOutcome(where: string, o: RunOutcome): string {
  switch (o.kind) {
    case "fell":
      return `Fell on ${where} after ${num(o.time)} seconds, ${num(Math.max(0, o.distance))} metres from the start.`;
    case "finished":
      return `Passed. Reached the end of ${where} in ${num(o.time)} seconds.`;
    case "timeout":
      return `Timed out on ${where} after ${num(o.time)} seconds, ${num(Math.max(0, o.distance))} metres from the start.`;
  }
}
