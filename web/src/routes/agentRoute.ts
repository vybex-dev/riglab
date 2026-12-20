// Auto agent route: model validation, 3D preview stage, test executor, and UI reporting.
import "../boot.css";
import "../styles/tool-chrome.css";
import "./agent.css";

import type * as ortType from "onnxruntime-web/wasm";
import { bootMarkup } from "../bootMarkup.ts";
import { finishBoot, mountBoot, unmountBoot } from "../boot.ts";
import { getBaseAssets, getOrt, getPolicyBytes, isRuntimeWarm } from "../runtime.ts";
import { renderToolBar, renderToolFooter, type RouteDispose, type Shell } from "../shell.ts";
import type { PhysicsBody } from "../physicsBody.ts";
import type { PolicyRunner } from "../policyRunner.ts";
import type { CrashRecord } from "../crashLog.ts";
import { mountCloudTrain } from "../cloudTrain.ts";
import { BISECT_STEPS, BOUNDARIES, buildPlan, labelOf, type Level } from "../agentPlan.ts";
import {
  buildReport,
  findings,
  type BoundaryFinding,
  type Check,
  type ErrorLog,
  type ModelInfo,
  type RunMeta,
  type RunResult,
} from "../agentReport.ts";
import { VIEW_NAMES, type ViewName } from "../compareStage.ts";
import { AgentStage } from "../agentStage.ts";
import { AgentError, runSession, validateAndCreateSession } from "../agentModel.ts";
import {
  executeTestCase,
  round,
  runBoundarySearch,
  runDeterminismCheck,
  runValidationChecks,
  stamp,
  type ExecutorDeps,
  type Simulated,
} from "../agentExecutor.ts";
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
} from "../agentUi.ts";

function agentHtml(shell: Shell): string {
  const compareHref = shell.routeHref("compare");
  return `${bootMarkup()}
    ${renderToolBar("agent", shell)}

    <div class="app">
      <aside class="rail setup" aria-label="Setup">
        <div class="rail-scroll">
          <section>
            <h2>1. Your model</h2>
            <div class="stack">
              <label class="btn solid photo">Upload .onnx<input type="file" id="modelFile" accept=".onnx" aria-label="Your .onnx policy" /></label>
              <div class="row2">
                <select id="bundled" aria-label="Bundled model"></select><button id="loadBundled" class="btn sm" type="button">Use</button>
              </div>
              <p class="note">Upload the policy you want tested. You can also drop the file on the 3D view.</p>
              <div id="modelInfo" class="info-card"></div>
            </div>
          </section>

          <section>
            <h2>2. What the agent tests</h2>
            <div class="stack">
              <select id="level" aria-label="How thorough">
                <option value="quick">Quick: corners of every ground</option>
                <option value="standard" selected>Standard: grid of every ground</option>
                <option value="full">Full: dense grid, more seeds</option>
              </select>
              <div id="cats"></div>
              <div class="opts">
                <label class="check"><input type="checkbox" id="boundary" checked /><span>Boundary search</span><small>finds the hardest value of each slider your model still passes</small></label>
                <label class="check"><input type="checkbox" id="frames" checked /><span>Keep the last 2 s of every fall</span><small>lets the Simulator replay it; makes the file larger</small></label>
                <label class="check"><input type="checkbox" id="preview" checked /><span>Live 3D preview <small id="previewNote"></small></span><small>limits speed to the dock setting; turn off for full speed</small></label>
                <label class="check"><input type="checkbox" id="autostart" checked /><span>Start as soon as the model is checked</span></label>
              </div>
              <p class="note" id="planInfo"></p>
            </div>
          </section>

          <section>
            <h2>Camera</h2>
            <div class="stack">
              <div class="chips tight" id="viewGrp" role="group" aria-label="Camera view">
                <button type="button" data-v="angle" aria-pressed="true">Angle</button><button type="button" data-v="side" aria-pressed="false">Side</button><button type="button" data-v="chase" aria-pressed="false">Chase</button><button type="button" data-v="front" aria-pressed="false">Front</button><button type="button" data-v="top" aria-pressed="false">Top</button>
              </div>
              <div class="row2">
                <span class="note" style="flex: 1">Orbit with mouse or trackpad</span><button id="zoomOut" class="btn sm" type="button" aria-label="Zoom out" title="Zoom out (-)" style="flex: none; width: 36px">&minus;</button><button id="zoomIn" class="btn sm" type="button" aria-label="Zoom in" title="Zoom in (+)" style="flex: none; width: 36px">+</button>
              </div>
            </div>
          </section>

          <section>
            <h2>What happens</h2>
            <ol class="how">
              <li>Your model is checked: right input and output size, no NaN.</li>
              <li>Odd inputs are fed to the challenge builder to catch software crashes.</li>
              <li>Every ground, grip, speed, shove and speed change is run, with the same physics and fall rules as the Simulator.</li>
              <li>Each fall is saved as a crash log. Each software error is saved as an error log.</li>
              <li>You press Export and get one JSON file.</li>
            </ol>
          </section>
        </div>
        <p class="keys">
          <span><kbd>Space</kbd> start / pause</span><span><kbd>1</kbd>&ndash;<kbd>5</kbd> view</span><span><kbd>+</kbd><kbd>&minus;</kbd> zoom</span>
        </p>
      </aside>

      <main class="stage">
        <div class="arena">
          <div class="lh">
            <span class="tag" aria-hidden="true">A</span>
            <div class="who">
              <strong id="stageModel">No model loaded</strong>
              <small id="stageSub">Upload a .onnx file or pick a bundled model to begin.</small>
            </div>
            <span class="pill" id="pillState">Idle</span>
          </div>
          <div class="view" id="stage">
            <div class="hud" id="hud" data-tone="idle">
              <div class="st"><span class="dot"></span><span id="status">loading...</span></div>
              <div class="clock"><span id="t_time">0.00</span><small>s</small></div>
              <div class="mg">
                <div><span>Runs</span><b id="t_done">0 / 0</b></div>
                <div><span>Speed</span><b id="t_speedup">-</b></div>
                <div><span>Passed</span><b class="p" id="t_pass">0</b></div>
                <div><span>Fell</span><b class="f" id="t_fall">0</b></div>
                <div><span>Too slow</span><b id="t_slow">0</b></div>
                <div><span>Errors</span><b class="f" id="t_err">0</b></div>
                <div><span>Time left</span><b id="t_eta">-</b></div>
              </div>
              <div class="prog" aria-hidden="true"><div id="barFill"></div></div>
            </div>
          </div>
          <div class="dock" role="toolbar" aria-label="Agent controls">
            <button id="start" class="go" type="button" data-on="false" disabled>Start agent</button>
            <button id="pause" type="button" disabled>Pause</button>
            <button id="stop" type="button" disabled>Stop</button>
            <span class="sep"></span>
            <div class="grp" id="rateGrp" role="group" aria-label="Preview speed">
              <button type="button" data-r="0.5" aria-pressed="false">0.5&times;</button><button type="button" data-r="1" aria-pressed="false">1&times;</button><button type="button" data-r="2" aria-pressed="false">2&times;</button><button type="button" data-r="4" aria-pressed="true">4&times;</button>
            </div>
          </div>
        </div>
      </main>

      <aside class="rail log" aria-label="Results">
        <div class="rail-scroll">
          <div id="recover" class="banner hidden">
            <div id="recoverText"></div>
            <div class="row2">
              <button id="recoverDownload" class="btn sm" type="button">Download partial log</button><button id="recoverDismiss" class="btn sm" type="button">Dismiss</button>
            </div>
          </div>
          <section>
            <h2>Result</h2>
            <div class="stack">
              <div id="summary"></div>
              <button id="export" class="btn solid" type="button" disabled>Export JSON</button>
              <p class="note">One file: results, crash logs, error logs and training hints. Import it on the Simulator page to watch any fall.</p>
            </div>
          </section>
          <section id="cloudTrain" hidden>
            <h2>Train from these crashes <span id="ctPill" class="pill">Idle</span></h2>
            <div class="ct-card">
              <p class="note">Sends the falls from this run to a Kaggle GPU, trains the v1 policy further on them, and opens the result in Compare.</p>
              <label class="ct-field">Iterations <select id="ctIter"></select></label>
              <label class="ct-field">Password <input id="ctPass" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" /></label>
              <label class="check"><input id="ctRemember" type="checkbox" /><span>Remember in this tab</span><small>Kept until you close the tab. Never saved otherwise.</small></label>
              <button id="ctStart" class="btn solid" type="button" disabled>Start training</button>
              <button id="ctCheck" class="btn" type="button" hidden>Check job</button>
              <div id="ctStatus" class="ct-status" role="status" aria-live="polite"></div>
              <div id="ctDone" class="row2" hidden>
                <a id="ctOpen" class="btn sm solid" href="${compareHref}" data-route="compare">Open Compare</a><button id="ctDownload" class="btn sm" type="button">Download .onnx</button>
              </div>
              <p id="ctNote" class="note"></p>
            </div>
          </section>
          <section>
            <h2>Live results</h2>
            <div id="results" class="list"></div>
          </section>
          <section>
            <h2>Error log</h2>
            <div class="stack">
              <div id="errors" class="list"></div>
              <p class="note">Software problems only (a model that returns NaN, a crashed run). Falls go to the crash log in the export.</p>
            </div>
          </section>
        </div>
        <p class="keys">
          <span><kbd>Space</kbd> start / pause</span><span><kbd>1</kbd>&ndash;<kbd>5</kbd> view</span><span><kbd>+</kbd><kbd>&minus;</kbd> zoom</span>
        </p>
      </aside>
    </div>

    ${renderToolFooter()}`;
}

export async function mount(root: HTMLElement, shell: Shell): Promise<RouteDispose> {
  shell.setDocumentMeta(
    "riglab : Auto agent, test your model on every ground",
    "Upload a policy and an agent runs it on every ground, shove and speed the simulator defines, logs each fall and exports one JSON file to train from.",
  );
  const warm = isRuntimeWarm();
  root.innerHTML = agentHtml(shell);
  mountBoot(warm);

  let disposed = false;
  let stopRequested = false;
  let paused = false;
  let live: { body: PhysicsBody; runner: PolicyRunner } | null = null;
  let stage: AgentStage | null = null;
  let session: ortType.InferenceSession | null = null;
  let unregShortcuts: (() => void) | null = null;
  let cloudTrainDispose: (() => void) | null = null;
  const ac = new AbortController();

  const cleanup = async () => {
    disposed = true;
    stopRequested = true;
    paused = false;
    ac.abort();
    unregShortcuts?.();
    cloudTrainDispose?.();
    unmountBoot();
    live?.body.dispose();
    live = null;
    stage?.dispose();
    stage = null;
    if (session) {
      await session.release();
      session = null;
    }
  };

  try {
    const [ort, { baseXml, spec, manifest }] = await Promise.all([getOrt(), getBaseAssets()]);
    if (disposed) return cleanup;

    let modelInfo: ModelInfo | null = null;
    let policyId = "";
    let results: RunResult[] = [];
    let crashes: CrashRecord[] = [];
    let errors: ErrorLog[] = [];
    let checks: Check[] = [];
    let limits: BoundaryFinding[] = [];
    let meta: RunMeta | null = null;

    let state: AgentState = "idle";
    let currentTestId: string | null = null;
    let previewOn = true;
    let previewRate = 4;
    let paceSim = 0;
    let paceWall = performance.now();
    const counts = { pass: 0, fall: 0, timeout: 0, error: 0 };
    let plannedTotal = 0;
    let startedAt = 0;
    let lastSpeedup = 0;

    const stageEl = $("stage");
    stage = new AgentStage(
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
      isStopRequested: () => stopRequested || disposed,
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
      const prev = session;
      session = null;
      if (prev) void prev.release();
      modelInfo = null;
      setState("loading");
      setStatus(`Loading ${name} ...`);
      try {
        const res = await validateAndCreateSession(bytes, name, spec);
        if (disposed) {
          await res.session.release();
          return;
        }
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
        if (disposed) return;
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
      previewOn = $<HTMLInputElement>("preview").checked && Boolean(stage?.hasWebGl);
      setState("running");
      cloudTrain.runStarted();
      updateTelemetry();
      renderSummary();
      saveCheckpoint(false, { model: modelInfo, meta, results, errors, checks, limits, crashCount: crashes.length });

      try {
        await runValidationChecks(executorDeps);
        if (!stopRequested && !disposed) await runDeterminismCheck(executorDeps);
        for (const tc of plan) {
          if (disposed || !(await executeTestCase(tc, `Test ${results.length + 1}/${plan.length}`, executorDeps))) break;
        }
        if (doBoundary && !stopRequested && !disposed) {
          const steps = BISECT_STEPS[level];
          for (const b of BOUNDARIES) {
            if (stopRequested || disposed) break;
            const found = await runBoundarySearch(b, steps, executorDeps);
            limits.push(found);
            plannedTotal = results.length;
            updateTelemetry();
            renderSummary();
          }
        }
      } catch (e) {
        if (!disposed) {
          logError({ stage: "agent", message: String((e as Error)?.message ?? e), stack: (e as Error)?.stack ?? "", test_id: currentTestId, challenge: null, sim_time: null });
        }
      }
      if (disposed) return;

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

    window.addEventListener(
      "error",
      (ev) => {
        logError({ stage: "page", message: ev.message || "script error", stack: ev.error?.stack ?? "", test_id: currentTestId, challenge: null, sim_time: null });
      },
      { signal: ac.signal },
    );
    window.addEventListener(
      "unhandledrejection",
      (ev) => {
        const r = ev.reason as Error | undefined;
        logError({ stage: "page", message: String(r?.message ?? ev.reason), stack: r?.stack ?? "", test_id: currentTestId, challenge: null, sim_time: null });
      },
      { signal: ac.signal },
    );

    mountCategoryCheckboxes();
    $<HTMLSelectElement>("level").onchange = refreshPlanInfo;
    $<HTMLInputElement>("boundary").onchange = refreshPlanInfo;
    $<HTMLInputElement>("preview").onchange = (e) => {
      previewOn = (e.target as HTMLInputElement).checked && Boolean(stage?.hasWebGl);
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
    document.querySelectorAll<HTMLButtonElement>("#viewGrp button").forEach((b) => (b.onclick = () => stage?.setView(b.dataset.v as ViewName)));
    for (const [id, d] of [["zoomIn", -1], ["zoomOut", 1]] as const) {
      let t: number;
      const b = $(id);
      b.onpointerdown = (e) => {
        e.preventDefault();
        stage?.zoom(d);
        t = window.setInterval(() => stage?.zoom(d), 70);
      };
      ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => b.addEventListener(ev, () => clearInterval(t)));
    }
    unregShortcuts = shell.registerShortcuts((e) => {
      const k = e.key.toLowerCase();
      if (k === " ") {
        e.preventDefault();
        if (state === "running" || state === "paused") $("pause").click();
        else $("start").click();
      } else if (k === "+" || k === "=") stage?.zoom(-1);
      else if (k === "-") stage?.zoom(1);
      else if (/^[1-5]$/.test(k)) stage?.setView(VIEW_NAMES[Number(k) - 1]);
    });

    const bundled = $<HTMLSelectElement>("bundled");
    bundled.add(new Option("Or try a bundled model", ""));
    manifest.versions.forEach((v) => bundled.add(new Option(v.label, v.id)));
    $("loadBundled").onclick = async () => {
      const v = manifest.versions.find((x) => x.id === bundled.value);
      if (!v) return;
      const bytes = await getPolicyBytes(v.file);
      if (!disposed) await loadModel(bytes, v.file);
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
      onOpenCompare: () => void shell.navigate("compare"),
    });
    cloudTrainDispose = () => cloudTrain.dispose?.();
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
  } catch (err) {
    if (!disposed) setStatus(`ERROR: ${err}`);
  }

  return cleanup;
}
