import { describe, expect, it } from "vitest";
import { courseFromAnswer } from "../src/aiCourse.ts";

describe("courseFromAnswer", () => {
  const answer = {
    pieces: [{ type: "stairs", rise_cm: 17 }, { type: "slope", direction: "down", slope_deg: 30, grip: 0.55 }],
    speed_mps: null, size_basis: "person", approximated: [], unsupported: [],
  };
  it("keeps order, scales, clamps and places the wet patch", () => {
    const { course, changes } = courseFromAnswer(answer, "stairs then a wet ramp down");
    expect(course.pieces.map((p) => p.type)).toEqual(["stairs", "slope"]);
    expect(course.pieces[0]).toMatchObject({ rise_cm: 7.5 });
    expect(course.pieces[1]).toMatchObject({ direction: "down", slope_deg: 15 });
    expect(course.patches).toHaveLength(1);
    expect(course.patches[0].start_m).toBeGreaterThan(1);
    expect(changes.length).toBeGreaterThan(0);
  });

  it("keeps a free design and clamps its blocks", () => {
    const blocks = [{ x: 2, y: 0, z: 0.2, length: 1, width: 1, height: 0.1, tilt_deg: 90, avoid: 0 }];
    const { course } = courseFromAnswer({ ...answer, pieces: [], blocks }, "a broken bridge");
    expect(course.blocks).toEqual([{ ...blocks[0], tilt_deg: 30 }]);
    expect(course.pieces).toEqual([{ type: "flat", length_m: 2.5 }]);
  });
});
