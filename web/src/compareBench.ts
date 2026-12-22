import type { Run } from "./coach.ts";
// Benchmark runner ("Run all scenarios") and results modal for Compare mode.
import { PRESETS, type Challenge } from "./challenge.ts";
import { downloadText } from "./crashLog.ts";
import { $, better, cap1, resOf, type Lane, type Res } from "./compareLane.ts";

const SUITE_CAP_S = 45;
const SUITE_OPEN_CAP_S = 12;

type Row = {
  name: string;
  challenge: Challenge;
  a: Res;
  b: Res;
  winner: 0 | 1 | null;
};

type Suite = {
  created: string;
  models: string[];
  disturbance: { shove_n: number; auto_s: number | null };
  rows: Row[];
};

export type BenchDeps = {
  lanes: Lane[];
  getChallenge: () => Challenge;
  getSpeed: () => number;
  getRate: () => number;
  setRate: (r: number) => void;
  getShoveN: () => number;
  getAutoEvery: () => number;
  isRunning: () => boolean;
  setRunning: (on: boolean) => void;
  setMaxSim: (t: number | null) => void;
  setChallenge: (input: unknown) => Promise<void>;
  idle: () => Promise<void>;
  applyLock: (active: boolean) => void;
  modelLabel: (i: number) => string;
};

function outcomeCell(r: Res, win: boolean) {
  const td = document.createElement("td");
  if (win) td.className = "win";
  const wrap = document.createElement("div");
  wrap.className = "oc";
  wrap.dataset.k = r.kind;
  const dot = document.createElement("span");
  dot.className = "dot";
  const text = document.createElement("div");
  const b = document.createElement("b");
  const small = document.createElement("small");
  if (r.kind === "finished") {
    b.textContent = `Finished in ${r.time.toFixed(1)} s`;
    small.textContent = `${r.dist.toFixed(2)} m covered`;
  } else if (r.kind === "fell") {
    b.textContent = `Fell at ${r.time.toFixed(1)} s`;
    small.textContent = `${cap1(r.reason ?? "fell")}, after ${r.dist.toFixed(2)} m`;
  } else {
    b.textContent = `Stayed up ${r.time.toFixed(0)} s`;
    small.textContent = `${r.dist.toFixed(2)} m covered`;
  }
  text.append(b, small);
  wrap.append(dot, text);
  td.append(wrap);
  return td;
}

export function initCompareBench(deps: BenchDeps) {
  let suite: { cancel: boolean } | null = null;
  let lastSuite: Suite | null = null;

  function showResults() {
    const s = lastSuite;
    if (!s) return;
    $("resSub").textContent =
      `${s.rows.length} scenarios. Shoves: ${s.disturbance.auto_s ? `${s.disturbance.shove_n} N every ${s.disturbance.auto_s} s` : "none"}.`;
    $("resA").textContent = s.models[0];
    $("resB").textContent = s.models[1];
    const body = $("resRows");
    body.replaceChildren();
    const score = [0, 0],
      ok = [0, 0];
    for (const r of s.rows) {
      const tr = document.createElement("tr");
      const name = document.createElement("td");
      name.className = "sn";
      name.textContent = r.name;
      tr.append(
        name,
        outcomeCell(r.a, r.winner === 0),
        outcomeCell(r.b, r.winner === 1),
      );
      body.append(tr);
      if (r.winner !== null) score[r.winner]++;
      if (r.a.kind !== "fell") ok[0]++;
      if (r.b.kind !== "fell") ok[1]++;
    }
    const tot = $("resTotal");
    tot.replaceChildren();
    [
      "Scenarios won",
      `${score[0]} of ${s.rows.length}, stayed up in ${ok[0]}`,
      `${score[1]} of ${s.rows.length}, stayed up in ${ok[1]}`,
    ].forEach((t) => {
      const td = document.createElement("td");
      td.textContent = t;
      tot.append(td);
    });
    const dlg = $<HTMLDialogElement>("results");
    if (!dlg.open) dlg.showModal();
  }

  async function runSuite(shoveEvery?: number): Promise<[Run[], Run[]] | null> {
    const coached: [Run[], Run[]] = [[], []];
    if (suite) return null;
    const saved = {
      challenge: { ...deps.getChallenge(), speed_mps: deps.getSpeed() },
      rate: deps.getRate(),
    };
    const run = { cancel: false };
    suite = run;
    $("suiteBar").hidden = false;
    deps.applyLock(true);
    const rows: Row[] = [];
    const names = Object.keys(PRESETS);
    // the coach runs every scenario twice: calm, then with regular shoves
    const passes = shoveEvery === undefined ? [null] : [0, shoveEvery];
    if (shoveEvery !== undefined) deps.setRate(4);
    try {
      for (let k = 0; k < names.length * passes.length && !run.cancel; k++) {
        const i = k % names.length;
        const every = passes[Math.floor(k / names.length)];
        $("suiteStep").textContent = `${k + 1} of ${names.length * passes.length}: ${names[i]}${every ? ", with shoves" : ""}`;
        $("suiteFill").style.width = `${(k / (names.length * passes.length)) * 100}%`;
        await deps.setChallenge(PRESETS[names[i]]);
        deps.setMaxSim(deps.lanes[0].goalX === null ? SUITE_OPEN_CAP_S : SUITE_CAP_S);
        if (every !== null) deps.lanes.forEach((l) => l.setAutoShove(every, deps.getShoveN()));
        deps.setRunning(true);
        while (deps.isRunning() && !run.cancel)
          await new Promise((r) => setTimeout(r, 40));
        deps.setRunning(false);
        await deps.idle();
        if (run.cancel) break;
        const [a, b] = deps.lanes.map(resOf);
        deps.lanes.forEach((l, j) => coached[j].push({ scenario: names[i], shoved: !!every, fell: [a, b][j].kind === "fell", speed: deps.getSpeed(), stats: { ...l.stats } }));
        rows.push({
          name: names[i],
          challenge: { ...deps.getChallenge() },
          a,
          b,
          winner: better(a, b),
        });
      }
    } finally {
      deps.setMaxSim(null);
      suite = null;
      $("suiteBar").hidden = true;
      await deps.setChallenge(saved.challenge);
      deps.setRate(saved.rate);
      deps.applyLock(false);
    }
    if (shoveEvery !== undefined) return run.cancel ? null : coached;
    if (!run.cancel && rows.length) {
      lastSuite = {
        created: new Date().toISOString(),
        models: [deps.modelLabel(0), deps.modelLabel(1)],
        disturbance: {
          shove_n: deps.getShoveN(),
          auto_s: deps.getAutoEvery() || null,
        },
        rows,
      };
      $("suiteLast").hidden = false;
      showResults();
    }
    return null;
  }

  const suiteJson = () =>
    JSON.stringify(
      { schema: 1, app: "riglab-compare-benchmark", ...lastSuite },
      null,
      1,
    );

  $("suiteBtn").onclick = () => void runSuite();
  $("suiteCancel").onclick = () => suite && (suite.cancel = true);
  $("suiteLast").onclick = () => showResults();
  $("resClose").onclick = () => $<HTMLDialogElement>("results").close();
  $("resCopy").onclick = () => void navigator.clipboard?.writeText(suiteJson());
  $("resDownload").onclick = () =>
    downloadText(`riglab-benchmark-${Date.now().toString(36)}.json`, suiteJson());

  return { isActive: () => !!suite, measure: () => runSuite(3) };
}
