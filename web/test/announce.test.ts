import { describe, expect, it } from "vitest";
import { PRESETS } from "../src/challenge.ts";
import { describeGround, describeOutcome } from "../src/announce.ts";

describe("screen-reader sentences", () => {
  it("describes every preset ground in words", () => {
    expect(describeGround(PRESETS["Stairs up (5 cm x 6)"])).toBe("stairs up, 6 steps of 5 cm");
    expect(describeGround(PRESETS["Slope down (10 deg)"])).toBe("10 degree slope down");
    expect(describeGround(PRESETS["Flat ground"])).toBe("flat ground");
    expect(describeGround(PRESETS["Mountain (13 deg, 1.2 m)"])).toContain("mountain");
  });

  it("says one step in the singular", () => {
    expect(describeGround({ ...PRESETS["Stairs up (5 cm x 6)"], steps: 1 })).toContain("1 step of");
  });

  it("always states the result as a word, with time and distance", () => {
    expect(describeOutcome("stairs up, 6 steps of 5 cm", { kind: "fell", time: 3.04, distance: 2.4 })).toBe(
      "Fell on stairs up, 6 steps of 5 cm after 3.0 seconds, 2.4 metres from the start.",
    );
    expect(describeOutcome("flat ground", { kind: "finished", time: 8.25 })).toMatch(/^Passed\./);
    expect(describeOutcome("flat ground", { kind: "timeout", time: 20, distance: 1 })).toMatch(/^Timed out/);
  });

  it("never prints a negative or NaN distance", () => {
    expect(describeOutcome("flat ground", { kind: "fell", time: 1, distance: -0.3 })).toContain("0.0 metres");
    expect(describeOutcome("flat ground", { kind: "fell", time: 1, distance: NaN })).toContain("0.0 metres");
  });
});
