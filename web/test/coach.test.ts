import { expect, test } from "vitest";
import { coach, emptyStats, type Run } from "../src/coach.ts";

test("the weaker model gets advice for where it trails", () => {
  const run = (fell: boolean, shoved: boolean): Run => ({ scenario: "stairs", shoved, fell, speed: 0.5, stats: { ...emptyStats(), n: 10, vx: 5, h: 3.6, h2: 1.296 } });
  const good = [run(false, false), run(false, true)];
  const bad = [run(true, false), run(false, true)];
  const r = coach(bad, good, [{ steps: "low", terrain: "no", pushes: "", smooth: "", speeds: "" }, null]);
  expect(r.weaker).toBe(0);
  expect(r.gaps.map((g) => g.metric)).toEqual(["falls"]);
  expect(r.gaps[0].how).toContain("rough ground");
  expect(coach(good, good, [null, null]).weaker).toBeNull();
});
