// Bundle budget check. Run after `npm run build`:
//   node tools/bundle_budget.mjs                   (or: npm run test:budget)
//   node tools/bundle_budget.mjs --write-baseline  (record today's sizes as the new baseline)
//
// For every route in bundle-budget.json it works out what the browser must download before the page
// can run: the HTML itself (inline CSS and JS included), the module script, every chunk that script
// statically imports or the HTML modulepreloads, and the stylesheets. It gzips each file and sums.
// Models (.onnx, .glb, .json) and .wasm binaries are not counted; they load lazily on their own.
//
// A route fails when it
//   1. is over its hard cap (cap_gz_kb),
//   2. grew more than max_growth_pct AND min_growth_kb against bundle-baseline.json (regression), or
//   3. pulls in a library it must not (e.g. the landing page importing onnxruntime-web or three.js).
//
// Exit code 1 on any failure. Also writes a Markdown table to $GITHUB_STEP_SUMMARY when set.
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, appendFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const distDir = resolve(root, opt("--dist", "dist"));
const budgetPath = resolve(root, opt("--budget", "bundle-budget.json"));
const baselinePath = resolve(root, opt("--baseline", "bundle-baseline.json"));
const jsonOut = opt("--json", null);

const KB = 1000; // same unit Vite prints
const kb = (bytes) => bytes / KB;
const fmt = (bytes) => kb(bytes).toFixed(2);
const gz = (buf) => gzipSync(buf, { level: 9 }).length;

if (!existsSync(distDir)) {
  console.error(`No build found at ${distDir}. Run \`npm run build\` first.`);
  process.exit(2);
}
const budget = JSON.parse(readFileSync(budgetPath, "utf8"));
const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : null;
const defaults = { max_growth_pct: 10, min_growth_kb: 2, ...(budget.defaults ?? {}) };

// "/riglab/assets/x.js", "/assets/x.js" and "./x.js" all reduce to a file name inside dist/assets.
const assetsRel = (href) => {
  const m = /assets\/([^"'`?#\s]+)/.exec(href);
  return m ? `assets/${m[1]}` : null;
};

const fileCache = new Map();
const read = (rel) => {
  if (!fileCache.has(rel)) {
    const abs = join(distDir, rel);
    if (!existsSync(abs)) throw new Error(`${rel} is referenced but missing from dist/`);
    const buf = readFileSync(abs);
    fileCache.set(rel, { buf, gz: gz(buf), text: rel.endsWith(".js") || rel.endsWith(".html") ? buf.toString("utf8") : "" });
  }
  return fileCache.get(rel);
};

// Static imports look like  from"./x.js"  /  import"./x.js"  (Rolldown uses backticks too).
const STATIC_IMPORT = /(?:\bfrom|\bimport)\s*["'`]\.\/([^"'`]+\.js)["'`]/g;
const DYNAMIC_IMPORT = /\bimport\(\s*["'`]\.\/([^"'`]+\.js)["'`]\s*\)/g;

function entryFiles(html) {
  const out = new Set();
  const tag = /<(script|link)\b[^>]*>/gi;
  for (const [t] of html.matchAll(tag)) {
    const isModuleScript = /^<script/i.test(t) && /type=["']module["']/i.test(t);
    const isPreload = /^<link/i.test(t) && /rel=["']modulepreload["']/i.test(t);
    const isCss = /^<link/i.test(t) && /rel=["']stylesheet["']/i.test(t);
    if (!(isModuleScript || isPreload || isCss)) continue;
    const href = /(?:src|href)=["']([^"']+)["']/i.exec(t)?.[1];
    const rel = href && assetsRel(href);
    if (rel) out.add(rel);
  }
  return [...out];
}

function mapDepsForChunk(indexJsText, chunkName) {
  const m = /__vite__mapDeps=\(i,m=__vite__mapDeps,d=\(m\.f\|\|\(m\.f=(\[[^\]]+\])\)\)\)=>/.exec(indexJsText);
  if (!m) return [];
  const table = JSON.parse(m[1]);
  const escaped = chunkName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const callRe = new RegExp(`import\\(["'\`]\\./${escaped}["'\`]\\),__vite__mapDeps\\((\\[[^\\]]+\\])\\)`);
  const call = callRe.exec(indexJsText);
  if (!call) return [];
  const indices = JSON.parse(call[1]);
  return indices.map((idx) => table[idx]).filter(Boolean);
}

function measureRoute(name, cfg) {
  const htmlRel = cfg.entry_chunk ? "index.html" : `${name}.html`;
  const html = read(htmlRel);
  const counted = new Map(); // file -> gz bytes
  counted.set(htmlRel, html.gz);
  const lazy = new Map();
  const queue = entryFiles(html.text);
  const indexEntryJs = queue.find((r) => r.endsWith(".js"));
  if (cfg.entry_chunk) {
    const assetsDir = join(distDir, "assets");
    const prefix = `${cfg.entry_chunk}-`;
    const entryJs = readdirSync(assetsDir).find((f) => f.startsWith(prefix) && f.endsWith(".js"));
    if (!entryJs) throw new Error(`No lazy chunk starting with ${prefix} found in dist/assets/`);
    queue.push(`assets/${entryJs}`);
    if (indexEntryJs) {
      for (const dep of mapDepsForChunk(read(indexEntryJs).text, entryJs)) queue.push(dep);
    }
  }
  while (queue.length) {
    const rel = queue.shift();
    if (counted.has(rel)) continue;
    const f = read(rel);
    counted.set(rel, f.gz);
    if (!rel.endsWith(".js")) continue;
    for (const m of f.text.matchAll(STATIC_IMPORT)) queue.push(`assets/${m[1]}`);
  }
  for (const rel of counted.keys()) {
    if (!rel.endsWith(".js")) continue;
    if (cfg.entry_chunk && rel === indexEntryJs) continue; // shell loader imports the other routes lazily
    for (const m of read(rel).text.matchAll(DYNAMIC_IMPORT)) {
      const lz = `assets/${m[1]}`;
      if (!counted.has(lz) && existsSync(join(distDir, lz))) lazy.set(lz, read(lz).gz);
    }
  }
  const total = [...counted.values()].reduce((a, b) => a + b, 0);
  const files = [...counted.entries()].sort((a, b) => b[1] - a[1]);
  const scanText = [html.text, ...[...counted.keys()].filter((r) => r.endsWith(".js")).map((r) => read(r).text)].join("\n");
  return { total, files, lazy: [...lazy.entries()].sort((a, b) => b[1] - a[1]), scanText };
}

const failures = [];
const rows = [];
const report = { unit: "gzip bytes", routes: {} };

for (const [name, cfg] of Object.entries(budget.routes)) {
  const htmlFile = cfg.entry_chunk ? "index.html" : `${name}.html`;
  if (!existsSync(join(distDir, htmlFile))) {
    failures.push(`${name}: dist/${htmlFile} does not exist (route removed? update bundle-budget.json)`);
    continue;
  }
  const r = measureRoute(name, cfg);
  const notes = [];
  let status = "ok";

  if (kb(r.total) > cfg.cap_gz_kb) {
    status = "FAIL";
    const msg = `${name}: ${fmt(r.total)} kB gz is over the ${cfg.cap_gz_kb} kB cap (+${(kb(r.total) - cfg.cap_gz_kb).toFixed(2)} kB)`;
    failures.push(msg);
    notes.push("over cap");
  }

  const base = baseline?.routes?.[name];
  let delta = null;
  if (base != null) {
    delta = r.total - base;
    const pct = base > 0 ? (delta / base) * 100 : 0;
    const maxPct = cfg.max_growth_pct ?? defaults.max_growth_pct;
    const minKb = cfg.min_growth_kb ?? defaults.min_growth_kb;
    if (pct > maxPct && kb(delta) > minKb) {
      status = "FAIL";
      failures.push(
        `${name}: grew ${pct.toFixed(1)}% (+${fmt(delta)} kB gz) against the baseline of ${fmt(base)} kB; limit is ${maxPct}% and ${minKb} kB. ` +
          `If the growth is intended, run \`npm run budget:baseline\` and commit bundle-baseline.json.`,
      );
      notes.push("regressed");
    }
  } else if (!flag("--write-baseline")) {
    notes.push("no baseline");
  }

  for (const lib of cfg.forbid ?? []) {
    const marker = budget.forbidden_markers?.[lib];
    if (!marker) {
      failures.push(`${name}: forbid entry "${lib}" has no marker in forbidden_markers`);
      continue;
    }
    if (r.scanText.includes(marker)) {
      status = "FAIL";
      const culprit = r.files.find(([rel]) => rel.endsWith(".js") && read(rel).text.includes(marker))?.[0] ?? "inline script";
      failures.push(`${name}: pulls in ${lib} (found in ${culprit}); this route must stay free of it`);
      notes.push(`has ${lib}`);
    }
  }

  rows.push({ name, title: cfg.title ?? name, total: r.total, cap: cfg.cap_gz_kb, delta, status, notes, files: r.files, lazy: r.lazy });
  report.routes[name] = {
    total: r.total,
    cap_bytes: cfg.cap_gz_kb * KB,
    files: Object.fromEntries(r.files),
    lazy: Object.fromEntries(r.lazy),
  };
}

// What is deliberately not counted, so nobody has to wonder where the weight went.
const excluded = readdirSync(distDir, { recursive: true })
  .map(String)
  .filter((f) => /\.(wasm|onnx|glb)$/.test(f) || /^models\//.test(f))
  .filter((f) => statSync(join(distDir, f)).isFile())
  .map((f) => [f, gz(readFileSync(join(distDir, f)))])
  .sort((a, b) => b[1] - a[1]);
report.excluded = Object.fromEntries(excluded);

// ---- print
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
console.log(`\nBundle budget (gzip, models and .wasm excluded) - ${distDir}\n`);
console.log(`${pad("route", 22)}${lpad("size kB", 10)}${lpad("cap kB", 9)}${lpad("vs baseline", 14)}  status`);
for (const r of rows) {
  const d = r.delta == null ? "-" : `${r.delta >= 0 ? "+" : ""}${fmt(r.delta)}`;
  console.log(`${pad(`${r.name} (${r.title})`, 22)}${lpad(fmt(r.total), 10)}${lpad(r.cap, 9)}${lpad(d, 14)}  ${r.status}${r.notes.length ? ` (${r.notes.join(", ")})` : ""}`);
}
console.log("\nLargest files per route:");
for (const r of rows) {
  console.log(`  ${r.name}`);
  for (const [rel, bytes] of r.files.slice(0, 4)) console.log(`    ${lpad(fmt(bytes), 8)} kB  ${rel}`);
  if (r.lazy.length) console.log(`    lazy (not counted): ${r.lazy.map(([rel, b]) => `${rel.replace(/^assets\//, "")} ${fmt(b)} kB`).join(", ")}`);
}
console.log(`\nExcluded from the budget (loaded lazily): ${excluded.slice(0, 6).map(([f, b]) => `${f.replace(/^assets\//, "")} ${fmt(b)} kB`).join(", ")}${excluded.length > 6 ? ` and ${excluded.length - 6} more` : ""}\n`);

if (jsonOut) writeFileSync(resolve(root, jsonOut), JSON.stringify(report, null, 2) + "\n");

if (process.env.GITHUB_STEP_SUMMARY) {
  const md = [
    "### Bundle budget",
    "",
    "Gzip kB loaded before each page runs. Models and `.wasm` are excluded.",
    "",
    "| Route | Size | Cap | vs baseline | Status |",
    "|---|---:|---:|---:|---|",
    ...rows.map((r) => {
      const d = r.delta == null ? "-" : `${r.delta >= 0 ? "+" : ""}${fmt(r.delta)}`;
      return `| ${r.name} (${r.title}) | ${fmt(r.total)} | ${r.cap} | ${d} | ${r.status === "ok" ? "ok" : `**FAIL** ${r.notes.join(", ")}`} |`;
    }),
    "",
    ...(failures.length ? ["**Failures**", "", ...failures.map((f) => `- ${f}`), ""] : []),
  ].join("\n");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
}

if (flag("--write-baseline")) {
  if (failures.some((f) => /over the .* kB cap|pulls in|does not exist/.test(f))) {
    console.error("Not writing a baseline while a hard rule is failing:\n  " + failures.join("\n  "));
    process.exit(1);
  }
  const out = {
    _about: "Written by `npm run budget:baseline`. Gzip bytes per route at the last accepted build. Commit it with the change that moved it.",
    routes: Object.fromEntries(rows.map((r) => [r.name, r.total])),
  };
  writeFileSync(baselinePath, JSON.stringify(out, null, 2) + "\n");
  console.log(`Baseline written to ${baselinePath}`);
  process.exit(0);
}

if (failures.length) {
  console.error("Bundle budget FAILED:\n" + failures.map((f) => `  - ${f}`).join("\n") + "\n");
  process.exit(1);
}
console.log("Bundle budget passed.");
