import assert from "node:assert";
import { cleanCourseAnswer } from "../src/course.js";

const out = cleanCourseAnswer(JSON.stringify({ pieces: [{ type: "lava" }, { type: "rough", rough_cm: -4 }], unsupported: ["<b>ladder"] }));
assert.deepEqual(out.pieces.map((p) => [p.type, p.rough_cm]), [["rough", null]]);
assert.ok(!out.unsupported[0].includes("<"));
assert.equal(cleanCourseAnswer("not json"), null);
console.log("course_check: PASS");
