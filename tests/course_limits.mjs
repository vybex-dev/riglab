// Regression test for the custom-course length limit (mountain and rough pieces are the long ones).
//
// Run from the repo root: node tests/course_limits.mjs
//
// Bug it guards against: a course that went past the length limit silently lost its LAST pieces, so
// "Add piece > Mountain/Rough" appeared to do nothing and importing a long course kept only part of it.
import assert from "node:assert/strict";
import { COURSE_SANE, cleanCourse, courseEndM, defaultPiece, pieceLength } from "../web/src/course.ts";
import { buildCourseGeometry } from "../web/src/courseGround.ts";

const course = (pieces) => ({ schema: 1, name: "t", speed_mps: 0.5, grip: 1, seed: 1, note: "", pieces, patches: [] });
const mountain = (slope_deg) => ({ type: "mountain", slope_deg, rough_cm: 2 });
const rough = (length_m) => ({ type: "rough", length_m, rough_cm: 3 });
const MAX = COURSE_SANE.max_course_m;

// 1. courseEndM is the same number cleanCourse checks: start pad + pieces + finish pad, up to the 0.3 m grid.
{
  const pieces = [defaultPiece("flat"), defaultPiece("mountain"), defaultPiece("rough")];
  const sum = pieces.reduce((s, p) => s + pieceLength(p), 0);
  const end = courseEndM(pieces);
  assert.ok(end >= COURSE_SANE.start_pad_m + sum + COURSE_SANE.finish_pad_m - 1e-9, "end covers all pieces and pads");
  assert.ok(end < COURSE_SANE.start_pad_m + sum + COURSE_SANE.finish_pad_m + COURSE_SANE.cell_m, "end is rounded up by less than one cell");
}

// 2. A mix of mountains and rough ground that used to be cut short now loads whole.
{
  const pieces = [mountain(8), rough(9), rough(9), mountain(13), rough(9)];
  const out = cleanCourse(course(pieces));
  assert.equal(out.course.pieces.length, 5, "all five mountain/rough pieces are kept");
  assert.equal(out.limitHit, false);
  assert.deepEqual(out.changes, []);
  buildCourseGeometry(course(pieces)); // and the ground builds
}

// 3. Past the limit, pieces are dropped, it says so, and limitHit is set so the UI can refuse the edit.
{
  const out = cleanCourse(course(Array.from({ length: 4 }, () => mountain(5))));
  assert.equal(out.limitHit, true);
  assert.ok(out.changes.some((c) => c.includes("course limit")), "a note explains the dropped piece");
  assert.ok(courseEndM(out.course.pieces) <= MAX + 1e-9, "what is kept fits the limit");
  assert.ok(out.course.pieces.length >= 1);
}

// 4. The first piece is never dropped, however long, and the piece-count limit also sets limitHit.
{
  const out = cleanCourse(course([mountain(3)]));
  assert.equal(out.course.pieces.length, 1);
  const crowded = cleanCourse(course(Array.from({ length: COURSE_SANE.max_pieces + 2 }, () => ({ type: "flat", length_m: 0.5 }))));
  assert.equal(crowded.course.pieces.length, COURSE_SANE.max_pieces);
  assert.equal(crowded.limitHit, true);
}

// 5. A normal course reports nothing.
{
  const out = cleanCourse(course([{ type: "flat", length_m: 2 }]));
  assert.equal(out.limitHit, false);
}

console.log("course_limits: ok");
