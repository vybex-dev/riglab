// Headless Node check for the single-entry shell router (src/shell.ts).
//   node tools/shell_check.mjs     (or: npm run test:shell)
import assert from "node:assert/strict";
import { parseRouteUrl } from "../src/shell.ts";

let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log("  ok  ", name);
};

ok("root and landing hash resolve to landing", () => {
  assert.deepEqual(parseRouteUrl("/", ""), { route: "landing", search: "" });
  assert.deepEqual(parseRouteUrl("/riglab/", "#/"), { route: "landing", search: "" });
  assert.deepEqual(parseRouteUrl("/riglab/index.html", "#landing"), { route: "landing", search: "" });
  assert.deepEqual(parseRouteUrl("/riglab/", "#modes"), { route: "landing", search: "" });
});

ok("hash routes resolve to challenge, compare, and agent", () => {
  assert.deepEqual(parseRouteUrl("/riglab/", "#/challenge"), { route: "challenge", search: "" });
  assert.deepEqual(parseRouteUrl("/riglab/", "#/compare"), { route: "compare", search: "" });
  assert.deepEqual(parseRouteUrl("/riglab/", "#/agent"), { route: "agent", search: "" });
});

ok("query parameters survive hash routing and legacy share links route correctly", () => {
  assert.deepEqual(parseRouteUrl("/riglab/", "#/challenge", "?c=abc&p=rough-8250"), {
    route: "challenge",
    search: "?c=abc&p=rough-8250",
  });
  assert.deepEqual(parseRouteUrl("/riglab/", "#/challenge?c=abc"), {
    route: "challenge",
    search: "?c=abc",
  });
  assert.deepEqual(parseRouteUrl("/riglab/", "", "?c=abc"), {
    route: "challenge",
    search: "?c=abc",
  });
  assert.deepEqual(parseRouteUrl("/riglab/", "", "?course=xyz"), {
    route: "challenge",
    search: "?course=xyz",
  });
  assert.deepEqual(parseRouteUrl("/riglab/", "", "?c=abc&pa=a&pb=b"), {
    route: "compare",
    search: "?c=abc&pa=a&pb=b",
  });
});

ok("legacy .html paths resolve cleanly", () => {
  assert.deepEqual(parseRouteUrl("/riglab/challenge.html", "", "?c=abc"), {
    route: "challenge",
    search: "?c=abc",
  });
  assert.deepEqual(parseRouteUrl("/riglab/compare.html", ""), {
    route: "compare",
    search: "",
  });
  assert.deepEqual(parseRouteUrl("/riglab/agent.html", ""), {
    route: "agent",
    search: "",
  });
});

console.log(`\nshell_check: PASS (${n} checks)`);
