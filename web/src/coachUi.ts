// The "How to improve" window in Compare.
import { coach, NAME, total, WEIGHT, type Habits, type Metric, type Run } from "./coach.ts";
import "./coach.css";
import { AI_URL } from "./askAi.ts";
import { relayHeaders } from "./relayToken.ts";

const QUESTIONS: [keyof Habits, string, [string, string][]][] = [
  ["steps", "Training iterations", [["low", "Under 3,000"], ["high", "3,000 or more"]]],
  ["terrain", "Trained on rough ground?", [["yes", "Yes"], ["no", "No"]]],
  ["pushes", "Pushed during training?", [["yes", "Yes"], ["no", "No"]]],
  ["smooth", "Smoothness or energy penalty?", [["yes", "Yes"], ["no", "No"]]],
  ["speeds", "Varied target speeds?", [["yes", "Yes"], ["no", "No"]]],
];

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", parent?: Element) => {
  const e = document.createElement(tag);
  e.textContent = text;
  parent?.append(e);
  return e;
};

/** Ask for training details (all optional), then run the tests. Resolves null if closed. */
export function askHabits(host: HTMLElement, name: string): Promise<Habits | null> {
  const d = el("dialog", "", host);
  d.className = "coach";
  el("h2", "How was your model trained?", d);
  el("p", `Optional. It makes the advice for ${name} more exact.`, d);
  const picks = QUESTIONS.map(([key, label, options]) => {
    const row = el("label", label, d);
    const s = el("select", "", row);
    s.add(new Option("Not sure", ""));
    for (const [v, t] of options) s.add(new Option(t, v));
    return [key, s] as const;
  });
  const go = el("button", "Run the tests", d);
  const close = el("button", "Cancel", d);
  go.className = "btn solid";
  close.className = "btn";
  return new Promise((resolve) => {
    let out: Habits | null = null;
    go.onclick = () => {
      out = Object.fromEntries(picks.map(([k, s]) => [k, s.value])) as Habits;
      d.close();
    };
    close.onclick = () => d.close();
    d.onclose = () => {
      d.remove();
      resolve(out);
    };
    d.showModal();
  });
}

export function showReport(host: HTMLElement, names: string[], a: Run[], b: Run[], habits: [Habits | null, Habits | null]) {
  const r = coach(a, b, habits);
  const d = el("dialog", "", host);
  d.className = "coach";
  d.onclose = () => d.remove();
  el("h2", r.weaker === null ? "The two models are about level" : `How to improve ${names[r.weaker]}`, d);
  const table = el("table", "", d);
  const row = (cells: string[]) => cells.forEach((c, i) => el(i ? "td" : "th", c, i ? table.rows[table.rows.length - 1] : el("tr", "", table)));
  const pct = (x: number) => `${Math.round(100 * x)}`;
  row(["Score out of 100", ...names]);
  for (const k of Object.keys(WEIGHT) as Metric[]) row([NAME[k], pct(r.scores[0][k]), pct(r.scores[1][k])]);
  row(["Overall (weighted)", pct(total(r.scores[0])), pct(total(r.scores[1]))]);
  for (const g of r.gaps) {
    el("h3", `${NAME[g.metric]}: ${pct(g.weak)} against ${pct(g.strong)}`, d);
    el("p", `${g.evidence} ${g.how}`.trim(), d);
  }
  if (r.weaker !== null && !r.gaps.length) el("p", "No single area is clearly behind.", d);
  el("p", "Smoothness is judged from torso bobbing and lean, not measured energy.", d).className = "fine";
  const ai = el("p", "", d);
  const close = el("button", "Close", d);
  close.className = "btn solid";
  close.onclick = () => d.close();
  d.showModal();
  if (r.weaker === null || !r.gaps.length || !AI_URL) return;
  ai.textContent = "Asking AI to explain...";
  void (async () => {
    try {
      const res = await fetch(AI_URL.replace(/\/+$/, "") + "/coach", {
        method: "POST",
        headers: { "content-type": "application/json", ...(await relayHeaders(AI_URL)) },
        body: JSON.stringify({ gaps: r.gaps.map((g) => ({ metric: g.metric, weak: g.weak, strong: g.strong, evidence: g.evidence, how: g.how })), habits: habits[r.weaker!] }),
        signal: AbortSignal.timeout(30_000),
      });
      const data = await res.json();
      if (!res.ok || !data.explanation) throw new Error();
      ai.textContent = `AI explanation: ${data.explanation}`;
    } catch {
      ai.textContent = "The AI explanation is not available right now. The advice above does not depend on it.";
    }
  })();
}
