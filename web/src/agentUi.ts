// UI state, telemetry, summary robustness map, crash-recovery checkpoints, and report export for Auto agent.
import { downloadText, REASON_TEXT, type CrashRecord } from "./crashLog.ts";
import {
  BISECT_STEPS,
  BOUNDARIES,
  CATEGORIES,
  VALIDATION_INPUTS,
  buildPlan,
  type Category,
  type Level,
} from "./agentPlan.ts";
import {
  buildReport,
  reportText,
  summarize,
  type BoundaryFinding,
  type Check,
  type ErrorLog,
  type ModelInfo,
  type RunMeta,
  type RunResult,
} from "./agentReport.ts";

export type AgentState = "idle" | "loading" | "ready" | "running" | "paused" | "done" | "stopped";

const CHECKPOINT_KEY = "riglab.agent.checkpoint.v1";

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function setProgress(done: number, total: number) {
  $("barFill").style.width = total ? `${Math.min(100, (100 * done) / total).toFixed(1)}%` : "0%";
}

export function setStatus(text: string, cls = "") {
  $("status").textContent = text;
  $("status").className = cls;
}

export function setUiState(s: AgentState) {
  const running = s === "running" || s === "paused";
  const startBtn = $<HTMLButtonElement>("start");
  startBtn.disabled = !(s === "ready" || s === "done" || s === "stopped");
  startBtn.dataset.on = String(s === "running");
  $<HTMLButtonElement>("pause").disabled = !running;
  $<HTMLButtonElement>("pause").textContent = s === "paused" ? "Resume" : "Pause";
  $<HTMLButtonElement>("stop").disabled = !running;
  for (const id of ["modelFile", "bundled", "loadBundled", "level"])
    $<HTMLInputElement>(id).disabled = running || s === "loading";
  document.querySelectorAll<HTMLInputElement>("#cats input").forEach((i) => (i.disabled = running));
  $<HTMLInputElement>("boundary").disabled = running;
  $<HTMLInputElement>("frames").disabled = running;
  $("hud").dataset.tone =
    s === "running" ? "run" : s === "done" ? "done" : s === "stopped" ? "fell" : "idle";
  const pill = $("pillState");
  const pillMap: Record<AgentState, [string, string]> = {
    idle: ["Idle", ""],
    loading: ["Loading", "live"],
    ready: ["Ready", ""],
    running: ["Running", "live"],
    paused: ["Paused", "live"],
    done: ["Done", "win"],
    stopped: ["Stopped", "lose"],
  };
  pill.textContent = pillMap[s][0];
  pill.dataset.tone = pillMap[s][1];
}

export function selectedCategories(): Category[] {
  return [...document.querySelectorAll<HTMLInputElement>("#cats input")]
    .filter((i) => i.checked)
    .map((i) => i.value as Category);
}

export function refreshPlanInfo() {
  const level = $<HTMLSelectElement>("level").value as Level;
  const n = buildPlan(level, selectedCategories()).length;
  const extra = $<HTMLInputElement>("boundary").checked
    ? ` + up to ${BOUNDARIES.length * (BISECT_STEPS[level] + 2)} boundary-search runs`
    : "";
  $("planInfo").textContent = `${n} runs${extra}, plus ${VALIDATION_INPUTS.length + 2} software checks.`;
}

export function mountCategoryCheckboxes() {
  const catBox = $("cats");
  for (const c of CATEGORIES) {
    const label = document.createElement("label");
    label.className = "check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = c.id;
    input.checked = true;
    input.onchange = refreshPlanInfo;
    const text = document.createElement("span");
    text.textContent = c.label;
    const hint = document.createElement("small");
    hint.textContent = c.hint;
    label.append(input, text, hint);
    catBox.append(label);
  }
}

export function prependErrorRow(log: ErrorLog) {
  const row = document.createElement("div");
  row.className = "r error";
  row.textContent = `${log.stage}: ${log.message.slice(0, 160)}${log.test_id ? `  (${log.test_id})` : ""}`;
  $("errors").prepend(row);
}

export function prependResultRow(result: RunResult) {
  const row = document.createElement("div");
  row.className = `r ${result.outcome}`;
  const tag = document.createElement("b");
  tag.textContent =
    result.outcome === "fall"
      ? "FALL"
      : result.outcome === "timeout"
        ? "SLOW"
        : result.outcome === "error"
          ? "ERROR"
          : "PASS";
  const text = document.createElement("span");
  text.textContent = ` ${result.label}`;
  const why = document.createElement("small");
  why.textContent =
    result.outcome === "pass"
      ? result.detail
      : result.reason
        ? `${REASON_TEXT[result.reason]} at ${result.sim_time} s, x = ${result.end.x} m`
        : result.detail;
  row.append(tag, text, why);
  const list = $("results");
  list.prepend(row);
  while (list.childElementCount > 300) list.lastElementChild?.remove();
}

export function updateTelemetryDom(
  done: number,
  plannedTotal: number,
  counts: { pass: number; fall: number; timeout: number; error: number },
  lastSpeedup: number,
  startedAt: number,
) {
  $("t_done").textContent = `${done} / ${plannedTotal}`;
  $("t_pass").textContent = String(counts.pass);
  $("t_fall").textContent = String(counts.fall);
  $("t_slow").textContent = String(counts.timeout);
  $("t_err").textContent = String(counts.error);
  $("t_speedup").textContent = lastSpeedup ? `${lastSpeedup.toFixed(0)}x` : "-";
  setProgress(done, plannedTotal);
  const elapsed = (performance.now() - startedAt) / 1000;
  const eta = done > 3 && plannedTotal > done ? (elapsed / done) * (plannedTotal - done) : null;
  $("t_eta").textContent = eta === null ? "-" : eta > 90 ? `${Math.round(eta / 60)} min` : `${Math.round(eta)} s`;
}

export function renderSummaryDom(
  results: RunResult[],
  errors: ErrorLog[],
  checks: Check[],
  limits: BoundaryFinding[],
) {
  const box = $("summary");
  box.replaceChildren();
  const add = (cls: string, text: string) => {
    const d = document.createElement("div");
    d.className = cls;
    d.textContent = text;
    box.append(d);
  };
  if (!results.length && !checks.length) return add("hint", "Nothing yet. Upload a model.");
  const bad = checks.filter((c) => !c.ok);
  if (checks.length)
    add(
      bad.length ? "line bad" : "line",
      bad.length
        ? `${bad.length} of ${checks.length} software checks failed: ${bad.map((c) => c.name).join("; ")}`
        : `${checks.length} software checks passed`,
    );
  if (results.length) {
    const s = summarize(results, errors);
    add("big", `${Math.round((s.pass_rate ?? 0) * 100)}% passed`);
    for (const [fam, t] of Object.entries(s.families))
      add(
        "line",
        `${fam.padEnd(12, " ")} ${t.pass}/${t.n - t.error}${t.fall ? `  ${t.fall} fell` : ""}${t.timeout ? `  ${t.timeout} slow` : ""}`,
      );
    const map = document.createElement("div");
    map.className = "rmap";
    map.title = "Robustness map: green = pass, red = fall, amber = too slow";
    const byFam = new Map<string, RunResult[]>();
    for (const r of results) {
      const list = byFam.get(r.family) ?? [];
      list.push(r);
      byFam.set(r.family, list);
    }
    for (const [fam, list] of byFam) {
      const row = document.createElement("div");
      row.className = "rmap-row";
      const lbl = document.createElement("span");
      lbl.className = "rmap-lbl";
      lbl.textContent = fam.replace("_", " ");
      const cells = document.createElement("div");
      cells.className = "rmap-cells";
      for (const r of list) {
        const dot = document.createElement("i");
        dot.dataset.o = r.outcome;
        dot.title = `${r.label}: ${r.outcome}`;
        cells.append(dot);
      }
      row.append(lbl, cells);
      map.append(row);
    }
    box.append(map);
  }
  for (const l of limits) {
    const text =
      l.status === "limit_found"
        ? `${l.id}: ok up to ${l.passes_up_to}, fails from ${l.fails_from} ${l.unit}`
        : l.status === "passes_whole_range"
          ? `${l.id}: ok to ${l.passes_up_to} ${l.unit}`
          : l.status === "fails_everywhere"
            ? `${l.id}: fails even at ${l.fails_from} ${l.unit}`
            : `${l.id}: could not finish`;
    add(l.status === "limit_found" || l.status === "fails_everywhere" ? "line warn" : "line", text);
  }
}

export function saveCheckpoint(
  finished: boolean,
  data: {
    model: ModelInfo | null;
    meta: RunMeta | null;
    results: RunResult[];
    errors: ErrorLog[];
    checks: Check[];
    limits: BoundaryFinding[];
    crashCount: number;
  },
) {
  try {
    localStorage.setItem(
      CHECKPOINT_KEY,
      JSON.stringify({
        saved: new Date().toISOString(),
        finished,
        model: data.model,
        meta: data.meta,
        results: data.results,
        errors: data.errors,
        checks: data.checks,
        limits: data.limits,
        crash_count: data.crashCount,
      }),
    );
  } catch {
    /* storage full or blocked */
  }
}

export function offerRecovery() {
  try {
    const raw = localStorage.getItem(CHECKPOINT_KEY);
    if (!raw) return;
    const cp = JSON.parse(raw) as {
      saved: string;
      finished: boolean;
      model: ModelInfo | null;
      meta: RunMeta | null;
      results: RunResult[];
      errors: ErrorLog[];
      checks: Check[];
      limits: BoundaryFinding[];
    };
    if (cp.finished || !cp.results?.length) return;
    const bar = $("recover");
    bar.classList.remove("hidden");
    $("recoverText").textContent =
      `The last agent run (${new Date(cp.saved).toLocaleString()}) did not finish: ${cp.results.length} runs were saved before the page stopped. This can happen if the tab crashed or was closed.`;
    $("recoverDownload").onclick = () => {
      const report = buildReport({
        model: cp.model ?? {
          name: "(unknown)",
          size_bytes: 0,
          sha256: "",
          input_name: "",
          input_size: 0,
          output_name: "",
          output_size: 0,
          inference_ms: 0,
        },
        meta: { ...(cp.meta as RunMeta), stopped_early: true },
        results: cp.results,
        crashes: [],
        errors: [
          ...cp.errors,
          {
            id: "err-recovered",
            created: cp.saved,
            stage: "page",
            message: "the previous run stopped without finishing (tab closed or crashed)",
            stack: "",
            test_id: null,
            challenge: null,
            sim_time: null,
          },
        ],
        checks: cp.checks,
        limits: cp.limits,
        env: { user_agent: navigator.userAgent, mujoco: "", ort: "" },
      });
      downloadText(`riglab_agent_partial_${cp.saved.slice(0, 10)}.json`, reportText(report));
    };
    $("recoverDismiss").onclick = () => {
      bar.classList.add("hidden");
      try {
        localStorage.removeItem(CHECKPOINT_KEY);
      } catch {
        /* nothing to do */
      }
    };
  } catch {
    /* damaged checkpoint */
  }
}

export function exportAgentReport(args: {
  modelInfo: ModelInfo | null;
  meta: RunMeta | null;
  results: RunResult[];
  crashes: CrashRecord[];
  errors: ErrorLog[];
  checks: Check[];
  limits: BoundaryFinding[];
  mujocoVersion: string;
  ortVersion: string;
}) {
  if (!args.modelInfo && !args.errors.length) return;
  const info: ModelInfo = args.modelInfo ?? {
    name: "(model did not load)",
    size_bytes: 0,
    sha256: "",
    input_name: "",
    input_size: 0,
    output_name: "",
    output_size: 0,
    inference_ms: 0,
  };
  const m: RunMeta = args.meta ?? {
    level: "-",
    categories: [],
    boundary_search: false,
    include_frames: false,
    started: new Date().toISOString(),
    finished: null,
    wall_seconds: 0,
    tests_planned: 0,
    stopped_early: true,
  };
  const report = buildReport({
    model: info,
    meta: m,
    results: args.results,
    crashes: args.crashes,
    errors: args.errors,
    checks: args.checks,
    limits: args.limits,
    env: { user_agent: navigator.userAgent, mujoco: args.mujocoVersion, ort: args.ortVersion },
  });
  const safe = info.name.replace(/\.onnx$/i, "").replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(0, 40) || "model";
  downloadText(`riglab_agent_${safe}_${new Date().toISOString().slice(0, 10)}.json`, reportText(report));
}
