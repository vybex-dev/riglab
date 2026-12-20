// Headless Node check for shareable links (src/shareLink.ts plus the helpers in challenge.ts).
//   node tools/share_check.mjs     (or: npm run test:share)
// Covers: round trips, links made before ?course= existed still open, damaged links are
// refused instead of crashing, and a link survives cleanChallenge / cleanCourse unchanged.
import assert from "node:assert/strict";
import { DEFAULT_CHALLENGE, PRESETS, challengeFromQuery, challengeToQuery, cleanChallenge } from "../src/challenge.ts";
import { DEFAULT_COURSE, cleanCourse } from "../src/course.ts";
import { MAX_SHARE_URL, buildQuery, decodeJson, encodeJson, parseShare, queryFor } from "../src/shareLink.ts";

let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log("  ok  ", name);
};

ok("every preset round-trips through a link", () => {
  for (const [name, c] of Object.entries(PRESETS)) {
    const back = challengeFromQuery(challengeToQuery(c));
    assert.ok(back, name);
    assert.deepEqual(cleanChallenge(back.raw).challenge, cleanChallenge(c).challenge, name);
  }
});

ok("the unclamped flag survives", () => {
  assert.equal(challengeFromQuery(challengeToQuery(DEFAULT_CHALLENGE, true)).unclamped, true);
  assert.equal(challengeFromQuery(challengeToQuery(DEFAULT_CHALLENGE, false)).unclamped, false);
});

ok("links made by the old encoder still open", () => {
  // Exactly what challengeToQuery produced before shareLink.ts existed.
  const c = { ...DEFAULT_CHALLENGE, ground: "stairs", steps: 9, note: "h\u00e9llo \u2603" };
  const bytes = new TextEncoder().encode(JSON.stringify(c));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const old = `?c=${btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}&u=1`;
  const s = parseShare(old);
  assert.equal(s.kind, "challenge");
  assert.equal(s.unclamped, true);
  assert.deepEqual(s.raw, c);
  assert.equal(challengeToQuery(c, true), old, "new links are byte-identical to old ones");
});

ok("a course round-trips and still validates", () => {
  const course = cleanCourse({
    ...DEFAULT_COURSE,
    name: "Caf\u00e9 \u2615 course",
    pieces: [
      { type: "flat", length_m: 2 },
      { type: "stairs", direction: "up", rise_cm: 6, tread_cm: 32, steps: 5 },
      { type: "slope", direction: "down", run_m: 4, slope_deg: 9 },
      { type: "mountain", slope_deg: 12, rough_cm: 3 },
    ],
    patches: [{ start_m: 3, length_m: 1, grip: 0.4, label: "wet" }],
  }).course;
  const q = buildQuery({ course, policy: "walk-2500" });
  const s = parseShare(q);
  assert.equal(s.kind, "course");
  assert.equal(s.policy, "walk-2500");
  assert.deepEqual(cleanCourse(s.raw).course, course);
});

ok("a course link beats a challenge link, and queryFor picks the course", () => {
  const course = { ...DEFAULT_COURSE };
  assert.equal(parseShare(queryFor({ course, challenge: DEFAULT_CHALLENGE })).kind, "course");
  assert.equal(parseShare(queryFor({ course: null, challenge: DEFAULT_CHALLENGE })).kind, "challenge");
});

ok("policy ids: kept when safe, dropped when not", () => {
  assert.equal(parseShare(buildQuery({ challenge: {}, policy: "rough-8250" })).policy, "rough-8250");
  assert.equal(parseShare("?c=e30&p=" + encodeURIComponent("../../x")).policy, undefined);
  assert.equal(parseShare("?c=e30&p=" + encodeURIComponent("<script>")).policy, undefined);
  assert.equal(buildQuery({ challenge: {}, policy: "a b" }).includes("p="), false);
});

ok("compare links carry both policies, and skip an empty one", () => {
  const both = parseShare(challengeToQuery(DEFAULT_CHALLENGE, false, { policies: ["a1", "b2"] }));
  assert.deepEqual(both.policies, ["a1", "b2"]);
  const one = parseShare(challengeToQuery(DEFAULT_CHALLENGE, false, { policies: ["a1", ""] }));
  assert.deepEqual(one.policies, ["a1", undefined]);
  assert.equal(parseShare(challengeToQuery(DEFAULT_CHALLENGE)).policies, undefined);
});

ok("damaged or hostile links give null, never an exception", () => {
  for (const bad of [
    "",
    "?",
    "?c=",
    "?c=!!!!",
    "?c=%%%",
    "?c=bm90IGpzb24", // base64 of "not json"
    "?course=eyJ", // truncated
    "?c=" + "A".repeat(50000), // far too long
    "?c=/9j/4AAQ", // not UTF-8 JSON
  ]) {
    assert.equal(parseShare(bad), null, JSON.stringify(bad.slice(0, 30)));
    assert.equal(challengeFromQuery(bad), null);
  }
});

ok("decoded junk is still cleaned by the validators", () => {
  const evil = parseShare("?c=" + encodeJson({ ground: "lava", steps: 1e9, grip: "x", note: "n".repeat(999) }));
  const { challenge, changes } = cleanChallenge(evil.raw);
  assert.equal(challenge.ground, "flat");
  assert.ok(challenge.steps <= 12);
  assert.ok(challenge.note.length <= 200);
  assert.ok(changes.length > 0);
  const course = cleanCourse(parseShare("?course=" + encodeJson({ pieces: Array(500).fill({ type: "flat", length_m: 99 }) })).raw);
  assert.ok(course.course.pieces.length <= 12);
});

ok("a biggest-size course stays under the length warning", () => {
  const piece = { type: "stairs", direction: "up", rise_cm: 5, tread_cm: 35, steps: 6 };
  const { course } = cleanCourse({
    ...DEFAULT_COURSE,
    pieces: Array(12).fill(piece),
    patches: Array(6).fill({ start_m: 3, length_m: 1, grip: 0.5, label: "wet floor patch" }),
    note: "x".repeat(200),
  });
  const url = "https://example.github.io/riglab/challenge.html" + buildQuery({ course, policy: "rough-8250" });
  assert.ok(url.length < MAX_SHARE_URL, `url is ${url.length} characters`);
  console.log(`        (largest course link: ${url.length} characters)`);
});

ok("decodeJson refuses empty input", () => {
  assert.throws(() => decodeJson(""));
});

console.log(`\nshare_check: PASS (${n} checks)`);
