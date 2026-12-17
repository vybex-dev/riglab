// Auto agent entry point: wires model validation, 3D preview stage, test executor, and UI reporting.
import * as ort from "onnxruntime-web/wasm";
import { finishBoot, loadBinary } from "./boot.ts";
import type { PhysicsBody } from "./physicsBody.ts";
import type { PolicyRunner, PolicySpec } from "./policyRunner.ts";
import type { CrashRecord } from "./crashLog.ts";
import { mountCloudTrain } from "./cloudTrain.ts";
import { BISECT_STEPS, BOUNDARIES, buildPlan, labelOf, type Level } from "./agentPlan.ts";
import {
  buildReport,
  findings,
  type BoundaryFinding,
  type Check,
  type ErrorLog,
  type ModelInfo,
  type RunMeta,
  type RunResult,
} from "./agentReport.ts";
import { VIEW_NAMES, type ViewName } from "./compareStage.ts";
import { AgentStage } from "./agentStage.ts";
import { AgentError, runSession, validateAndCreateSession } from "./agentModel.ts";
import {
  executeTestCase,
  round,
  runBoundarySearch,
  runDeterminismCheck,
  runValidationChecks,
  stamp,
  type ExecutorDeps,
  type Simulated,
} from "./agentExecutor.ts";
import {
  $,
  exportAgentReport,
  mountCategoryCheckboxes,
  offerRecovery,
  prependErrorRow,
  prependResultRow,
  refreshPlanInfo,
  renderSummaryDom,
  saveCheckpoint,
  selectedCategories,
  setProgress,
  setStatus,
  setUiState,
  updateTelemetryDom,
  type AgentState,
} from "./agentUi.ts";

const base = import.meta.env.BASE_URL;
ort.env.wasm.wasmPaths = { wasm: base + "ort/ort-wasm-simd-threaded.wasm" };
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmBinary = await loadBinary("ort", base + "ort/ort-wasm-simd-threaded.wasm");

type PolicyVersion = { id: string; label: string; file: string; card?: string };
const baseXml = await (await fetch(base + "models/riglab.xml")).text();
const spec = (await (await fetch(base + "models/policy_spec.json")).json()) as PolicySpec;
const manifest = (await (await fetch(base + "models/policies.json")).json()) as {
  default: string;
  versions: PolicyVersion[];
};

let session: ort.InferenceSession | null = null;
let modelInfo: ModelInfo | null = null;
let policyId = "";
let results: RunResult[] = [];
let crashes: CrashRecord[] = [];
let errors: ErrorLog[] = [];
let checks: Check[] = [];
let limits: BoundaryFinding[] = [];
let meta: RunMeta | null = null;

let state: AgentState = "idle";
let stopRequested = false;
let paused = false;
let currentTestId: string | null = null;
let live: { body: PhysicsBody; runner: PolicyRunner } | null = null;
let previewOn = true;
let previewRate = 4;
let paceSim = 0;
let paceWall = performance.now();
const counts = { pass: 0, fall: 0, timeout: 0, error: 0 };
let plannedTotal = 0;
let startedAt = 0;
let lastSpeedup = 0;

const stageEl = $("stage");
const stage = new AgentStage(
  stageEl,
  matchMedia("(prefers-reduced-motion: reduce)").matches,
  () => live,
  () => previewOn,
);

const setState = (s: AgentState) => {
  state = s;
  setUiState(s);
};
const renderSummary = () => renderSummaryDom(results, errors, checks, limits);
const updateTelemetry = () =>
  updateTelemetryDom(results.length, plannedTotal, counts, lastSpeedup, startedAt);

function logError(e: Omit<ErrorLog, "id" | "created">): ErrorLog {
  const log: ErrorLog = { id: "err-" + stamp(), created: new Date().toISOString(), ...e };
  errors.push(log);
  prependErrorRow(log);
  return log;
}

function clearRunData() {
  results = [];
  crashes = [];
  errors = [];
  checks = [];
  limits = [];
  meta = null;
  $("results").replaceChildren();
  $("errors").replaceChildren();
  setProgress(0, 0);
  renderSummary();
  $<HTMLButtonElement>("export").disabled = true;
}

function record(sim: Simulated) {
  const { result, crash } = sim;
  results.push(result);
  if (crash) crashes.push(crash);
  counts[result.outcome]++;
  lastSpeedup = result.wall_ms > 0 ? result.sim_time / (result.wall_ms / 1000) : 0;
  prependResultRow(result);
  updateTelemetry();
  if (results.length % 10 === 0)
    saveCheckpoint(false, { model: modelInfo, meta, results, errors, checks, limits, crashCount: crashes.length });
  if (results.length % 5 === 0) renderSummary();
}

const executorDeps: ExecutorDeps = {
  baseXml,
  spec,
  stage,
  infer: (obs) => runSession(session, obs),
  getPolicyId: () => policyId,
  getModelInfo: () => modelInfo,
  isStopRequested: () => stopRequested,
  isPaused: () => paused,
  isPreviewOn: () => previewOn,
  getPreviewRate: () => previewRate,
  wantFrames: () => $<HTMLInputElement>("frames").checked,
  setLive: (v) => {
    live = v;
  },
  setCurrentTestId: (id) => {
    currentTestId = id;
  },
  setStatus,
  setTimeLabel: (t) => {
    $("t_time").textContent = t;
  },
  logError,
  record,
  pushCheck: (c) => checks.push(c),
  getPace: () => ({ sim: paceSim, wall: paceWall }),
  setPace: (sim, wall) => {
    paceSim = sim;
    paceWall = wall;
  },
};

async function loadModel(bytes: Uint8Array, name: string): Promise<void> {
  clearRunData();
  session = null;
  modelInfo = null;
  setState("loading");
  setStatus(`Loading ${name} ...`);
  try {
    const res = await validateAndCreateSession(bytes, name, spec);
    session = res.session;
    modelInfo = res.modelInfo;
    policyId = res.policyId;
    checks.push({ id: "model-contract", name: "Model fits the robot", ok: true, detail: res.detail });
    $("modelInfo").textContent =
      `${name}\n${modelInfo.input_size} inputs -> ${modelInfo.output_size} outputs | ${(bytes.length / 1024).toFixed(0)} KB | sha ${modelInfo.sha256.slice(0, 10)} | ${modelInfo.inference_ms} ms per decision`;
    $("modelInfo").classList.remove("bad");
    $("stageModel").textContent = name;
    $("stageSub").textContent =
      `${modelInfo.input_size} inputs -> ${modelInfo.output_size} outputs · ${(bytes.length / 1024).toFixed(0)} KB · ${modelInfo.inference_ms} ms/decision`;
    setState("ready");
    setStatus("Model is OK. Ready.");
    refreshPlanInfo();
    if ($<HTMLInputElement>("autostart").checked) void startAgent();
  } catch (e) {
    const stageName = e instanceof AgentError ? e.stage : "model_load";
    const message = String((e as Error)?.message ?? e);
    logError({ stage: stageName, message, stack: (e as Error)?.stack ?? "", test_id: null, challenge: null, sim_time: null });
    checks.push({ id: "model-contract", name: "Model fits the robot", ok: false, detail: message });
    $("modelInfo").textContent = `${name}\nCannot use this model: ${message}`;
    $("modelInfo").classList.add("bad");
    $("stageModel").textContent = name;
    $("stageSub").textContent = message;
    setState("idle");
    setStatus("This model cannot be tested. See the error log on the right; you can still export it.");
    $<HTMLButtonElement>("export").disabled = false;
    renderSummary();
  }
}

async function startAgent() {
  if (!session || !modelInfo || state === "running") return;
  const level = $<HTMLSelectElement>("level").value as Level;
  const cats = selectedCategories();
  const plan = buildPlan(level, cats);
  const doBoundary = $<HTMLInputElement>("boundary").checked;
  const keepChecks = checks.filter((c) => c.id === "model-contract");

  results = [];
  crashes = [];
  limits = [];
  checks = keepChecks;
  errors = errors.filter((e) => e.stage === "model_load" || e.stage === "model_contract");
  counts.pass = counts.fall = counts.timeout = counts.error = 0;
  $("results").replaceChildren();
  $("errors").replaceChildren();
  plannedTotal = plan.length;
  stopRequested = false;
  paused = false;
  startedAt = performance.now();
  meta = {
    level,
    categories: cats,
    boundary_search: doBoundary,
    include_frames: $<HTMLInputElement>("frames").checked,
    started: new Date().toISOString(),
    finished: null,
    wall_seconds: 0,
    tests_planned: plan.length,
    stopped_early: false,
  };
  previewOn = $<HTMLInputElement>("preview").checked && stage.hasWebGl;
  setState("running");
  cloudTrain.runStarted();
  updateTelemetry();
  renderSummary();
  saveCheckpoint(false, { model: modelInfo, meta, results, errors, checks, limits, crashCount: crashes.length });

  try {
    await runValidationChecks(executorDeps);
    if (!stopRequested) await runDeterminismCheck(executorDeps);
    for (const tc of plan) {
      if (!(await executeTestCase(tc, `Test ${results.length + 1}/${plan.length}`, executorDeps))) break;
    }
    if (doBoundary && !stopRequested) {
      const steps = BISECT_STEPS[level];
      for (const b of BOUNDARIES) {
        if (stopRequested) break;
        const found = await runBoundarySearch(b, steps, executorDeps);
        limits.push(found);
        plannedTotal = results.length;
        updateTelemetry();
        renderSummary();
      }
    }
  } catch (e) {
    logError({ stage: "agent", message: String((e as Error)?.message ?? e), stack: (e as Error)?.stack ?? "", test_id: currentTestId, challenge: null, sim_time: null });
  }

  const stopped = stopRequested;
  meta.finished = new Date().toISOString();
  meta.wall_seconds = round((performance.now() - startedAt) / 1000, 1);
  meta.stopped_early = stopped;
  plannedTotal = Math.max(plannedTotal, results.length);
  updateTelemetry();
  setState(stopped ? "stopped" : "done");
  setStatus(
    stopped ? `Stopped. ${results.length} runs saved. You can export what was done.` : `Finished ${results.length} runs in ${meta.wall_seconds} s. Press Export.`,
    stopped ? "" : "done",
  );
  $<HTMLButtonElement>("export").disabled = false;
  renderSummary();
  saveCheckpoint(true, { model: modelInfo, meta, results, errors, checks, limits, crashCount: crashes.length });
  cloudTrain.runFinished(crashes.length);
}

addEventListener("error", (ev) => {
  logError({ stage: "page", message: ev.message || "script error", stack: ev.error?.stack ?? "", test_id: currentTestId, challenge: null, sim_time: null });
});
addEventListener("unhandledrejection", (ev) => {
  const r = ev.reason as Error | undefined;
  logError({ stage: "page", message: String(r?.message ?? ev.reason), stack: r?.stack ?? "", test_id: currentTestId, challenge: null, sim_time: null });
});

mountCategoryCheckboxes();
$<HTMLSelectElement>("level").onchange = refreshPlanInfo;
$<HTMLInputElement>("boundary").onchange = refreshPlanInfo;
$<HTMLInputElement>("preview").onchange = (e) => {
  previewOn = (e.target as HTMLInputElement).checked && stage.hasWebGl;
  document.querySelectorAll<HTMLButtonElement>("#rateGrp button").forEach((b) => (b.disabled = !previewOn));
};
if (!stage.hasWebGl) {
  $<HTMLInputElement>("preview").checked = false;
  $<HTMLInputElement>("preview").disabled = true;
  $("previewNote").textContent = "(no WebGL on this device)";
  previewOn = false;
  document.querySelectorAll<HTMLButtonElement>("#viewGrp button, #rateGrp button, #zoomIn, #zoomOut").forEach((b) => (b.disabled = true));
}

function setRate(r: number) {
  previewRate = r;
  paceSim = live?.runner.time ?? 0;
  paceWall = performance.now();
  document.querySelectorAll("#rateGrp button").forEach((b) =>
    b.setAttribute("aria-pressed", String(Number((b as HTMLElement).dataset.r) === r)),
  );
}
document.querySelectorAll<HTMLButtonElement>("#rateGrp button").forEach((b) => (b.onclick = () => setRate(Number(b.dataset.r))));
document.querySelectorAll<HTMLButtonElement>("#viewGrp button").forEach((b) => (b.onclick = () => stage.setView(b.dataset.v as ViewName)));
for (const [id, d] of [["zoomIn", -1], ["zoomOut", 1]] as const) {
  let t: number;
  const b = $(id);
  b.onpointerdown = (e) => {
    e.preventDefault();
    stage.zoom(d);
    t = window.setInterval(() => stage.zoom(d), 70);
  };
  ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => b.addEventListener(ev, () => clearInterval(t)));
}
addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const tag = document.activeElement?.tagName ?? "";
  const k = e.key.toLowerCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return;
  if (tag === "INPUT" && (document.activeElement as HTMLInputElement).type !== "range") return;
  if (tag === "BUTTON" && (k === " " || k === "enter")) return;
  if (k === " ") {
    e.preventDefault();
    if (state === "running" || state === "paused") $("pause").click();
    else $("start").click();
  } else if (k === "+" || k === "=") stage.zoom(-1);
  else if (k === "-") stage.zoom(1);
  else if (/^[1-5]$/.test(k)) stage.setView(VIEW_NAMES[Number(k) - 1]);
});

const bundled = $<HTMLSelectElement>("bundled");
bundled.add(new Option("Or try a bundled model", ""));
manifest.versions.forEach((v) => bundled.add(new Option(v.label, v.id)));
$("loadBundled").onclick = async () => {
  const v = manifest.versions.find((x) => x.id === bundled.value);
  if (!v) return;
  const bytes = await loadBinary("policy", base + "models/policies/" + v.file);
  await loadModel(bytes, v.file);
};
$<HTMLInputElement>("modelFile").onchange = async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  await loadModel(new Uint8Array(await file.arrayBuffer()), file.name);
};
stageEl.addEventListener("dragover", (e) => e.preventDefault());
stageEl.addEventListener("drop", async (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (file && state !== "running") await loadModel(new Uint8Array(await file.arrayBuffer()), file.name);
});

$("start").onclick = () => void startAgent();
$("pause").onclick = () => {
  paused = !paused;
  setState(paused ? "paused" : "running");
  if (paused) setStatus("Paused. The current run waits where it is.");
};
$("stop").onclick = () => {
  stopRequested = true;
  paused = false;
  setStatus("Stopping ...");
};
$("export").onclick = () =>
  exportAgentReport({
    modelInfo,
    meta,
    results,
    crashes,
    errors,
    checks,
    limits,
    mujocoVersion: (spec as unknown as { mujoco_version?: string }).mujoco_version ?? "",
    ortVersion: String((ort.env as unknown as { versions?: { common?: string } }).versions?.common ?? ""),
  });

setState("idle");
stage.setView("angle");
renderSummary();
refreshPlanInfo();
offerRecovery();
const cloudTrain = mountCloudTrain({
  report: () => buildReport({ model: modelInfo!, meta: meta!, results, crashes, errors, checks, limits, env: { user_agent: navigator.userAgent, mujoco: "", ort: "" } }),
});
setStatus("Upload your .onnx model. The agent does the rest.");
(window as unknown as { __agent: unknown }).__agent = {
  loadModel,
  startAgent,
  findings: () => findings(results, limits, errors),
  get results() { return results; },
  get crashes() { return crashes; },
  get errors() { return errors; },
  get checks() { return checks; },
  get limits() { return limits; },
  get state() { return state; },
  report: () => buildReport({ model: modelInfo!, meta: meta!, results, crashes, errors, checks, limits, env: { user_agent: navigator.userAgent, mujoco: "", ort: "" } }),
  labelOf,
};
finishBoot();
document.documentElement.dataset.ready = "1";
