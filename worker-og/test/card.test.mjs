// Node check for the card worker's pure parts, plus a real render to PNG.
//   npm test   (inside worker-og/)
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import satori from "satori";
import { Resvg } from "@resvg/resvg-js";
import { PRESETS } from "../../web/src/challenge.ts";
import { buildQuery, encodeJson } from "../../web/src/shareLink.ts";
import { renderCardSvg } from "../src/card.js";
import { cardModel, cardText } from "../src/model.js";
import { fitProfile, profilePoints, piecesFromChallenge } from "../src/profile.js";

const require = createRequire(import.meta.url);
const font = (w) => readFileSync(require.resolve(`@fontsource/inter/files/inter-latin-${w}-normal.woff`));
const fonts = [
  { name: "Inter", data: font(400), weight: 400, style: "normal" },
  { name: "Inter", data: font(700), weight: 700, style: "normal" },
];

let n = 0;
const ok = async (name, fn) => {
  await fn();
  n++;
  console.log("  ok  ", name);
};

await ok("every preset becomes a model and a profile that starts at 0,0 and is finite", () => {
  for (const [name, c] of Object.entries(PRESETS)) {
    const m = cardModel(buildQuery({ challenge: c, policy: "v1-phase3" }));
    assert.ok(m, name);
    const pts = profilePoints(m.pieces, m.seed);
    assert.deepEqual(pts[0], [0, 0]);
    assert.ok(pts.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)), name);
    assert.ok(pts.length >= 3, name);
  }
});

await ok("stairs rise by exactly steps x rise_cm; down stairs go below the start", () => {
  const up = profilePoints(piecesFromChallenge({ ...PRESETS["Stairs up (5 cm x 6)"], steps: 4, rise_cm: 5 }), 1);
  assert.ok(Math.abs(Math.max(...up.map((p) => p[1])) - 0.2) < 1e-9);
  const down = profilePoints(piecesFromChallenge({ ...PRESETS["Stairs down (5 cm x 6)"], steps: 4, rise_cm: 5 }), 1);
  assert.ok(Math.abs(Math.min(...down.map((p) => p[1])) + 0.2) < 1e-9);
});

await ok("the same link always draws the same ground; a different seed draws different bumps", () => {
  const rough = piecesFromChallenge(PRESETS["Rough ground (3 cm)"]);
  assert.deepEqual(profilePoints(rough, 7), profilePoints(rough, 7));
  assert.notDeepEqual(profilePoints(rough, 7), profilePoints(rough, 8));
});

await ok("the fitted drawing stays inside its box", () => {
  const box = { w: 520, h: 360, pad: 24 };
  for (const c of Object.values(PRESETS)) {
    const f = fitProfile(profilePoints(piecesFromChallenge(c), c.seed), box);
    const nums = [...f.fill.matchAll(/-?\d+(?:\.\d+)?/g)].map((x) => Number(x[0]));
    assert.ok(nums.every((v) => v >= 0 && v <= Math.max(box.w, box.h)), c.ground);
    assert.ok(f.robot.base - f.robot.height >= 0, `${c.ground}: robot head inside the box`);
  }
});

await ok("damaged or empty links give no model; a course link gives a course model", () => {
  assert.equal(cardModel("?c=%%%"), null);
  assert.equal(cardModel(""), null);
  const course = { schema: 1, name: "Stairs then slope", speed_mps: 0.5, grip: 0.9, seed: 3, note: "", pieces: [{ type: "stairs", direction: "up", rise_cm: 5, tread_cm: 32, steps: 3 }, { type: "slope", direction: "down", run_m: 3, slope_deg: 8 }], patches: [] };
  const m = cardModel(`?course=${encodeJson(course)}`);
  assert.equal(m.kind, "course");
  assert.equal(m.heading, "Stairs then slope");
  assert.match(m.sub, /2 pieces: stairs, slope/);
});

await ok("hostile input is cleaned: out-of-range numbers are clamped, markup stays text, the query is re-built", () => {
  const evil = { ...PRESETS["Flat ground"], note: "<script>alert(1)</script>", speed_mps: 999, grip: -5 };
  const m = cardModel(`?c=${encodeJson(evil)}&p=${encodeURIComponent("x&y=<b>")}`);
  assert.ok(m);
  assert.equal(m.policy, undefined, "bad policy id dropped");
  assert.ok(!m.query.includes("script") && !m.query.includes("<"), "re-encoded query carries no raw input");
  const t = cardText(m);
  assert.ok(!/<|>/.test(t.title + t.description));
  assert.ok(Number(m.chips[0][1].split(" ")[0]) <= 1.5, "speed clamped");
});

await ok("og text fits the limits chat apps cut at", () => {
  for (const c of Object.values(PRESETS)) {
    const t = cardText(cardModel(buildQuery({ challenge: c, policy: "v1-phase3" })));
    assert.ok(t.title.length <= 90 && t.description.length <= 200);
  }
});

await ok("every preset renders to a real 1200x630 PNG, and one is saved for inspection", async () => {
  mkdirSync(new URL("../out/", import.meta.url), { recursive: true });
  for (const [name, c] of Object.entries(PRESETS)) {
    const m = cardModel(buildQuery({ challenge: c, policy: "v1-phase3" }));
    const svg = await renderCardSvg(satori, fonts, m);
    const png = new Resvg(svg, { fitTo: { mode: "width", value: 1200 } }).render();
    assert.equal(png.width, 1200);
    assert.equal(png.height, 630);
    const bytes = png.asPng();
    assert.ok(bytes.length > 10_000, `${name}: not an empty image`);
    writeFileSync(new URL(`../out/${name.replace(/[^a-z0-9]+/gi, "_")}.png`, import.meta.url), bytes);
  }
});

console.log(`\ncard tests: PASS (${n} checks)`);
