// axe-core (WCAG 2.0/2.1 A and AA) against the four real pages in a real browser, so colour
// contrast and the live "?" dialog are judged for real. jsdom (test/shell.a11y.test.ts) cannot
// do either. Runs nightly from lighthouse.yml:
//   npm i --no-save playwright && npx playwright install chromium && npm run build && node tools/axe_pages.mjs
// It serves dist/ itself, so no vite preview is needed.
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const { chromium } = await import("playwright");

const DIST = join(import.meta.dirname, "..", "dist");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".onnx": "application/octet-stream", ".glb": "model/gltf-binary", ".xml": "application/xml" };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
  let file = join(DIST, path);
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!existsSync(file)) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "credentialless",
  });
  createReadStream(file).pipe(res);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const origin = `http://127.0.0.1:${server.address().port}`;

const PAGES = [
  { name: "Landing", url: `${origin}/`, ready: ".route-landing, body[data-route=landing]" },
  { name: "Simulator", url: `${origin}/#/challenge`, ready: "#run", keys: true },
  { name: "Compare", url: `${origin}/#/compare`, ready: "#run", keys: true },
  { name: "Auto agent", url: `${origin}/#/agent`, ready: "#start", keys: true },
];

const browser = await chromium.launch();
let failed = 0;
for (const p of PAGES) {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  await page.goto(p.url);
  await page.waitForSelector(p.ready, { timeout: 60000 });
  if (p.keys) {
    await page.keyboard.press("?");
    await page.waitForSelector("dialog[open].keys-dialog");
  }
  await page.evaluate(axeSource);
  const result = await page.evaluate(() =>
    // oxlint-disable-next-line no-undef
    axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } }),
  );
  const v = result.violations;
  console.log(`${v.length ? "FAIL" : "ok  "} ${p.name}${p.keys ? " (with the ? dialog open)" : ""}: ${v.length} violation(s)`);
  for (const x of v) {
    failed++;
    console.log(`   ${x.impact} ${x.id}: ${x.help}`);
    for (const n of x.nodes.slice(0, 3)) console.log(`     ${n.target.join(" ")}`);
  }
  await page.close();
}
await browser.close();
server.close();
if (failed) {
  console.log(`\n${failed} accessibility violation(s).`);
  process.exit(1);
}
