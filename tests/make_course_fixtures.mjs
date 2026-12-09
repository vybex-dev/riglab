// Generates tests/course_fixtures.json from the TypeScript course geometry builder.
//
// Run from repo root: node tests/make_course_fixtures.mjs
// Phase C runs tests/course_parity.py against this file to prove Python matches the browser.
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COURSE_PRESETS } from "../web/src/course.ts";
import { buildCourseGeometry } from "../web/src/courseGround.ts";

const here = dirname(fileURLToPath(import.meta.url));

const extraCourses = [
  {
    schema: 1,
    name: "Rough ground with seed",
    speed_mps: 0.5,
    grip: 1.0,
    seed: 42,
    note: "fixture: rough with seed",
    pieces: [
      { type: "flat", length_m: 1.5 },
      { type: "rough", length_m: 6.0, rough_cm: 4 },
      { type: "flat", length_m: 2.0 },
    ],
    patches: [],
  },
  {
    schema: 1,
    name: "Two wet patches on flat and slope",
    speed_mps: 0.6,
    grip: 1.0,
    seed: 7,
    note: "fixture: two patches",
    pieces: [
      { type: "flat", length_m: 4.0 },
      { type: "slope", direction: "up", run_m: 5.0, slope_deg: 6 },
    ],
    patches: [
      { start_m: 1.8, length_m: 1.8, grip: 0.5, label: "wet" },
      { start_m: 6.0, length_m: 2.1, grip: 0.2, label: "ice" },
    ],
  },
  {
    schema: 1,
    name: "Mountain then stairs up",
    speed_mps: 0.5,
    grip: 0.9,
    seed: 13,
    note: "fixture: ending in stairs",
    pieces: [
      { type: "mountain", slope_deg: 14, rough_cm: 3 },
      { type: "stairs", direction: "up", rise_cm: 6, tread_cm: 35, steps: 5 },
    ],
    patches: [{ start_m: 6.9, length_m: 1.5, grip: 0.3, label: "very slippery" }],
  },
];

const courses = [...COURSE_PRESETS, ...extraCourses];

function sample20(raw, nx, ny) {
  const total = nx * ny;
  const out = [];
  for (let k = 0; k < 20; k++) {
    const idx = Math.floor((k * (total - 1)) / 19);
    const iy = Math.floor(idx / nx);
    const ix = idx % nx;
    out.push({ ix, iy, height: Number(raw[idx].toFixed(6)) });
  }
  return out;
}

const fixtures = courses.map((rawCourse) => {
  const geo = buildCourseGeometry(rawCourse);
  return {
    name: geo.course.name,
    course: geo.course,
    ground_hash: geo.groundHash,
    nx: geo.layout.nx,
    ny: geo.layout.ny,
    x_end: geo.layout.xEnd,
    goal_x: geo.layout.goalX,
    samples: sample20(geo.raw, geo.layout.nx, geo.layout.ny),
  };
});

const outPath = resolve(here, "course_fixtures.json");
writeFileSync(outPath, JSON.stringify({ schema: 1, fixtures }, null, 2) + "\n");
console.log(`Wrote ${fixtures.length} fixtures to ${outPath}`);
