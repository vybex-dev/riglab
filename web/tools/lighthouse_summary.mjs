// Turns the Lighthouse CI reports in .lighthouseci/ into a Markdown table (median run per page).
//   node tools/lighthouse_summary.mjs            prints it
// In GitHub Actions it also appends the table to the job summary.
import { readdirSync, readFileSync, existsSync, appendFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const dir = resolve(dirname(fileURLToPath(import.meta.url)), "..", process.argv[2] ?? ".lighthouseci");
if (!existsSync(dir)) {
  console.error(`No Lighthouse reports in ${dir}.`);
  process.exit(2);
}

const byUrl = new Map();
for (const f of readdirSync(dir).filter((n) => /^lhr-.*\.json$/.test(n))) {
  const lhr = JSON.parse(readFileSync(join(dir, f), "utf8"));
  const page = new URL(lhr.finalUrl ?? lhr.requestedUrl).pathname.replace(/^\//, "");
  if (!byUrl.has(page)) byUrl.set(page, []);
  byUrl.get(page).push(lhr);
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const score = (l, id) => Math.round((l.categories[id]?.score ?? 0) * 100);
const num = (l, id) => l.audits[id]?.numericValue ?? 0;

const lines = [
  "### Lighthouse (median of runs, desktop, simulated throttling)",
  "",
  "| Page | Runs | Performance | Accessibility | Best practices | FCP ms | LCP ms | TBT ms | CLS |",
  "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
];
for (const [page, runs] of [...byUrl.entries()].sort()) {
  const m = (f) => median(runs.map(f));
  lines.push(
    `| ${page} | ${runs.length} | ${m((l) => score(l, "performance"))} | ${m((l) => score(l, "accessibility"))} | ${m((l) => score(l, "best-practices"))} | ` +
      `${Math.round(m((l) => num(l, "first-contentful-paint")))} | ${Math.round(m((l) => num(l, "largest-contentful-paint")))} | ` +
      `${Math.round(m((l) => num(l, "total-blocking-time")))} | ${m((l) => num(l, "cumulative-layout-shift")).toFixed(3)} |`,
  );
}
const out = lines.join("\n");
console.log(out);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, out + "\n");
