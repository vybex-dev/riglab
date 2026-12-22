import { askHabits, showReport } from "../coachUi.ts";
// Compare route: two robots, same ground, same speed, same shoves.
import "../boot.css";
import "../styles/tool-chrome.css";
import "./compare.css";

import { bootMarkup } from "../bootMarkup.ts";
import { finishBoot, mountBoot, unmountBoot } from "../boot.ts";
import { getBaseAssets, getPolicyBytes, isRuntimeWarm, markRuntimeWarm, type PolicyVersion } from "../runtime.ts";
import { renderToolBar, renderToolFooter, type RouteDispose, type Shell } from "../shell.ts";
import { parseShare } from "../shareLink.ts";
import { PRESETS, challengeFromQuery, cleanChallenge, type Challenge } from "../challenge.ts";
import { describeChallenge, downloadText } from "../crashLog.ts";
import { warmAi } from "../askAi.ts";
import { Telemetry } from "../compareCharts.ts";
import { feedPendingModel } from "../cloudModel.ts";
import { $, Lane, SLOT, cap1, computeOutcome, resOf } from "../compareLane.ts";
import { initCompareBench } from "../compareBench.ts";
import { initCompareControls } from "../compareControls.ts";

function compareHtml(shell: Shell): string {
  return `${bootMarkup()}
    ${renderToolBar("compare", shell)}
    <div class="app">
      <aside class="rail" aria-label="Test setup">
        <div class="rail-scroll">
          <section>
            <h2>Scenario</h2>
            <div class="stack">
              <select id="preset" aria-label="Ready-made scenario"></select>
              <textarea id="aiText" rows="2" maxlength="500" placeholder="Or describe it: six steep wet stairs going up" aria-label="Describe the ground"></textarea>
              <div class="row2">
                <label class="btn sm photo"><span id="aiPhotoLbl">Add photo</span><input id="aiPhoto" type="file" accept="image/*" /></label><button id="aiAsk" class="btn sm solid" type="button">Build scenario</button>
              </div>
              <div id="aiPhotoWrap" class="photo-prev" hidden>
                <img id="aiPhotoImg" alt="Uploaded terrain photo" />
                <button id="aiPhotoClear" class="btn sm" type="button">Remove</button>
              </div>
              <p class="note" id="aiStatus" aria-live="polite"></p>
              <p class="note" id="aiClamp" aria-live="polite"></p>
            </div>
          </section>
          <section>
            <h2>Ground</h2>
            <div class="stack">
              <div class="chips" id="groundChips" role="group" aria-label="Ground type">
                <button type="button" data-g="flat" aria-pressed="false">Flat</button><button type="button" data-g="stairs" aria-pressed="false">Stairs</button><button type="button" data-g="slope" aria-pressed="false">Slope</button><button type="button" data-g="mountain" aria-pressed="false">Mountain</button><button type="button" data-g="rough" aria-pressed="false">Rough</button>
              </div>
              <div class="chips" id="dirChips" role="group" aria-label="Direction">
                <button type="button" data-d="up" aria-pressed="true">Up</button><button type="button" data-d="down" aria-pressed="false">Down</button>
              </div>
              <div class="stack" id="fields"></div>
              <label class="chk" title="Turn off the trained-range clamp to test terrain beyond what the policy trained on"><input type="checkbox" id="unclamped" /> Push past training (off-clamp)</label>
              <div id="seedRow" class="row2" style="align-items: end">
                <label class="f" style="display: block"><span>Seed for the bumps</span><input id="seed" type="number" min="0" step="1" /></label><button id="newSeed" class="btn sm" type="button" style="flex: none; max-width: 104px">Shuffle</button>
              </div>
              <p class="note" id="changes" aria-live="polite"></p>
            </div>
          </section>
          <section>
            <h2>Walk command</h2>
            <div class="f">
              <label for="speed">Forward speed</label><output id="speedV">0.5 m/s</output><input id="speed" type="range" min="0" max="1" step="0.1" />
            </div>
          </section>
          <section>
            <h2>Disturbance <small>same for both</small></h2>
            <div class="stack">
              <div class="f">
                <label for="force">Shove strength</label><output id="forceV">120 N</output><input id="force" type="range" min="40" max="240" step="10" value="120" />
              </div>
              <label class="lbl" id="autoLbl">Automatic shoves</label>
              <div class="chips" id="autoChips" role="group" aria-label="Automatic shoves">
                <button type="button" data-s="0" aria-pressed="true">Off</button><button type="button" data-s="3" aria-pressed="false">Every 3 s</button><button type="button" data-s="5" aria-pressed="false">Every 5 s</button>
              </div>
            </div>
          </section>
          <section>
            <h2>Camera <small>both lanes</small></h2>
            <div class="stack">
              <div class="chips tight" id="viewGrp" role="group" aria-label="Camera view">
                <button type="button" data-v="angle" data-keep aria-pressed="true">Angle</button><button type="button" data-v="side" data-keep aria-pressed="false">Side</button><button type="button" data-v="chase" data-keep aria-pressed="false">Chase</button><button type="button" data-v="front" data-keep aria-pressed="false">Front</button><button type="button" data-v="top" data-keep aria-pressed="false">Top</button>
              </div>
              <label class="chk"><input type="checkbox" id="showScan" data-keep checked /> Show height scan rays (105)</label>
              <div class="row2">
                <button id="link" class="btn sm tog" type="button" data-keep aria-pressed="true" title="Move both cameras together (L)">Link cameras</button><button id="zoomOut" class="btn sm" type="button" data-keep aria-label="Zoom out" style="flex: none; width: 36px">&minus;</button><button id="zoomIn" class="btn sm" type="button" data-keep aria-label="Zoom in" style="flex: none; width: 36px">+</button>
              </div>
            </div>
          </section>
          <section>
            <h2>Benchmark</h2>
            <div class="stack">
              <p class="note">Runs both models through every ready-made scenario and scores each one. Shoves follow the settings above.</p>
              <button id="suiteBtn" class="btn solid" type="button">Run all scenarios</button>
              <button id="suiteLast" class="btn" type="button" hidden>Show last results</button>
              <button id="coachBtn" class="btn" type="button" title="Test your model against ours and see what to improve">How to improve</button>
            </div>
          </section>
          <section>
            <details class="json">
              <summary>Scenario as JSON</summary>
              <textarea id="json" spellcheck="false" aria-label="Scenario JSON"></textarea>
              <div class="row2" style="margin-top: 8px">
                <button id="loadJson" class="btn sm" type="button">Apply</button><button id="copyJson" class="btn sm" type="button">Copy</button><button id="shareLink" class="btn sm" type="button">Share link</button>
              </div>
              <p class="note" id="shareNote" aria-live="polite"></p>
            </details>
          </section>
        </div>
        <p class="keys">
          <span><kbd>Space</kbd> run</span><span><kbd>R</kbd> reset</span><span><kbd>S</kbd> shove</span><span><kbd>1</kbd>&ndash;<kbd>5</kbd> view</span><span><kbd>L</kbd> link cameras</span><span><kbd>+</kbd><kbd>&minus;</kbd> zoom</span>
        </p>
      </aside>

      <main class="stage">
        <div class="arena">
          <div class="lanes">
            <section class="lane a">
              <div class="lh">
                <span class="tag">A</span>
                <div class="who">
                  <select id="selA" aria-label="Model for robot A"></select><small id="cardA"></small>
                </div>
                <label class="btn sm photo" title="Run your own policy (.onnx) as robot A">Load .onnx<input id="fileA" type="file" accept=".onnx" /></label><span class="pill" id="pillA" hidden></span>
              </div>
              <div class="view" id="viewA">
                <div class="hud" id="hudA" data-tone="idle">
                  <div class="st"><span class="dot"></span><span id="a-state">Ready</span></div>
                  <div class="why" id="a-why" hidden></div>
                  <div class="clock"><span id="a-time">0.0</span><small>s</small></div>
                  <div class="mg">
                    <div><span>Distance</span><b><i id="a-dist" style="font-style: normal">0.00</i><em>m</em></b></div>
                    <div><span>Speed</span><b><i id="a-speed" style="font-style: normal">0.00</i><em>m/s</em></b></div>
                    <div><span>Upright</span><b id="a-up">1.00</b></div>
                    <div><span title="Torso origin height above ground (1.2 m robot stands at ~0.36 m)">Torso height</span><b><i id="a-h" style="font-style: normal">0.00</i><em>m</em></b></div>
                  </div>
                  <div class="prog"><i id="a-prog"></i></div>
                </div>
                <div class="push" id="a-push">Shoved</div>
              </div>
            </section>
            <section class="lane b">
              <div class="lh">
                <span class="tag">B</span>
                <div class="who">
                  <select id="selB" aria-label="Model for robot B"></select><small id="cardB"></small>
                </div>
                <label class="btn sm photo" title="Run your own policy (.onnx) as robot B">Load .onnx<input id="fileB" type="file" accept=".onnx" /></label><span class="pill" id="pillB" hidden></span>
              </div>
              <div class="view" id="viewB">
                <div class="hud" id="hudB" data-tone="idle">
                  <div class="st"><span class="dot"></span><span id="b-state">Ready</span></div>
                  <div class="why" id="b-why" hidden></div>
                  <div class="clock"><span id="b-time">0.0</span><small>s</small></div>
                  <div class="mg">
                    <div><span>Distance</span><b><i id="b-dist" style="font-style: normal">0.00</i><em>m</em></b></div>
                    <div><span>Speed</span><b><i id="b-speed" style="font-style: normal">0.00</i><em>m/s</em></b></div>
                    <div><span>Upright</span><b id="b-up">1.00</b></div>
                    <div><span title="Torso origin height above ground (1.2 m robot stands at ~0.36 m)">Torso height</span><b><i id="b-h" style="font-style: normal">0.00</i><em>m</em></b></div>
                  </div>
                  <div class="prog"><i id="b-prog"></i></div>
                </div>
                <div class="push" id="b-push">Shoved</div>
              </div>
            </section>
          </div>
          <button class="swap" id="swap" type="button" title="Swap A and B" aria-label="Swap models A and B">
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
              <path d="M2 5h9M8.5 2.5L11 5 8.5 7.5M12 9H3M5.5 6.5L3 9l2.5 2.5" />
            </svg>
          </button>
          <div class="suite" id="suiteBar" hidden>
            <div><b id="suiteName">Benchmark</b> <span id="suiteStep"></span></div>
            <div class="meter"><i id="suiteFill"></i></div>
            <button id="suiteCancel" class="btn sm" type="button" data-keep>Cancel</button>
          </div>
          <div class="dock" role="toolbar" aria-label="Run controls">
            <button id="run" class="go" type="button" data-on="false">Run both</button>
            <button id="reset" type="button">Reset</button>
            <button id="shove" type="button">Shove both</button>
            <span class="sep"></span>
            <div class="grp" id="rateGrp" role="group" aria-label="Playback speed">
              <button type="button" data-r="0.5" aria-pressed="false">0.5&times;</button><button type="button" data-r="1" aria-pressed="true">1&times;</button><button type="button" data-r="2" aria-pressed="false">2&times;</button><button type="button" data-r="4" aria-pressed="false">4&times;</button>
            </div>
          </div>
        </div>

        <section class="tele" id="tele" aria-label="Head to head">
          <div class="verdict">
            <p class="sc" id="scenarioLine"></p>
            <h2 id="headline" data-tone="idle">Loading the models...</h2>
            <p id="subline"></p>
            <div class="acts">
              <button id="export" class="btn sm" type="button">Export run</button><button id="teleToggle" class="btn sm" type="button" aria-expanded="true">Hide charts</button>
            </div>
          </div>
          <div class="trk" id="trk" aria-hidden="true">
            <div class="lnr a"><i id="fillA"></i><span class="tok" id="tokA">A</span></div>
            <div class="lnr b"><i id="fillB"></i><span class="tok" id="tokB">B</span></div>
            <span class="flag" id="flag"></span>
            <div class="ends"><span>Start</span><span id="endLbl">Finish</span></div>
          </div>
          <div class="chart">
            <h3>Distance <small>metres over time</small></h3>
            <div class="cv"><canvas id="cvDist"></canvas></div>
          </div>
          <div class="chart">
            <h3>Upright <small>1 is standing straight</small></h3>
            <div class="cv"><canvas id="cvUp"></canvas></div>
          </div>
        </section>
      </main>
    </div>
    ${renderToolFooter()}
    <p class="sr" id="announce" aria-live="polite"></p>

    <dialog id="results" aria-labelledby="resTitle">
      <div class="sheet">
        <header>
          <h2 id="resTitle">Benchmark results</h2>
          <p id="resSub"></p>
        </header>
        <div class="body">
          <table>
            <thead>
              <tr>
                <th>Scenario</th>
                <th><span class="tag">A</span><span id="resA"></span></th>
                <th><span class="tag b">B</span><span id="resB"></span></th>
              </tr>
            </thead>
            <tbody id="resRows"></tbody>
            <tfoot><tr id="resTotal"></tr></tfoot>
          </table>
        </div>
        <footer>
          <button id="resCopy" class="btn" type="button">Copy JSON</button><button id="resDownload" class="btn" type="button">Download JSON</button><button id="resClose" class="btn solid" type="button">Close</button>
        </footer>
      </div>
    </dialog>`;
}

export async function mount(root: HTMLElement, shell: Shell): Promise<RouteDispose> {
  shell.setDocumentMeta(
    "riglab : Compare, two models on the same ground",
    "Run two riglab policies side by side on the same terrain, shove them, vary the ground, or upload your own model and compare it.",
  );
  const warm = isRuntimeWarm();
  root.innerHTML = compareHtml(shell);
  mountBoot(warm);

  let disposed = false;
  let rafId = 0;
  let unregShortcuts: (() => void) | null = null;
  let lanes: Lane[] = [];
  const uploaded: ({ bytes: Uint8Array; name: string } | undefined)[] = [undefined, undefined];

  const cleanup = async () => {
    disposed = true;
    if (rafId) cancelAnimationFrame(rafId);
    unregShortcuts?.();
    unmountBoot();
    await Promise.all(lanes.map((l) => l.dispose()));
  };

  try {
    const { baseXml, spec, manifest } = await getBaseAssets();
    if (disposed) return cleanup;

    const SHOVE_STEPS = 5,
      COOLDOWN_S = 1,
      SUITE_RATE = 8;
    const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

    let challenge: Challenge = cleanChallenge(PRESETS["Flat ground"]).challenge;
    let unclamped = false;
    let showScan = true;
    let pushBannerText = "Shoved";
    let pushBannerUntil = 0;
    let speed = challenge.speed_mps,
      shoveN = 120,
      autoEvery = 0,
      rate = 1,
      running = false,
      nextShove = 0,
      linked = true,
      leader = 0,
      maxSim: number | null = null;

    const tele = new Telemetry($("cvDist"), $("cvUp"));
    const getSimTime = () => Math.max(0, ...lanes.map((l) => l.time));

    const cache = new Map<string, string>();
    const put = (id: string, v: string) => {
      if (cache.get(id) !== v) {
        cache.set(id, v);
        $(id).textContent = v;
      }
    };

    const runLabel = () => (lanes.every((l) => l.done) ? "Run again" : getSimTime() > 0 ? "Resume" : "Run both");
    function setRunning(on: boolean) {
      running = on;
      const effectiveRate = bench.isActive() ? SUITE_RATE : rate;
      for (const l of lanes) {
        l.setRate(effectiveRate);
        l.setRunning(on);
      }
      const b = $("run");
      b.textContent = on ? "Pause" : runLabel();
      b.dataset.on = String(on);
    }

    const laneCtx = {
      baseXml,
      spec,
      reduceMotion,
      isRunning: () => running,
      getSimTime,
      getShoveN: () => shoveN,
      getShowScan: () => showScan,
      getPushBanner: () => ({ text: pushBannerText, until: pushBannerUntil }),
      onLeaderChange: (idx: number) => {
        leader = idx;
      },
      onEpSelected: (info: { backend: "webgpu" | "webgl" | "wasm"; shared: boolean; offscreen: boolean }) => {
        shell.setInferenceBadge(info);
      },
      onTelemetrySample: (laneIdx: number, t: number, x: number, upright: number) => {
        tele.push(laneIdx, t, x, upright);
      },
      onTelemetryEnd: (laneIdx: number, t: number, kind: "fell" | "done") => {
        tele.end(laneIdx, t, kind);
      },
      onLaneDone: () => {
        if (lanes.length && lanes.every((l) => l.done) && running) setRunning(false);
      },
      onError: (_idx: number, msg: string) => {
        setRunning(false);
        put("headline", "Something stopped the run");
        put("subline", msg);
      },
    };
    lanes = await Promise.all([
      Lane.create($("viewA"), "a", 0, laneCtx),
      Lane.create($("viewB"), "b", 1, laneCtx),
    ]);
    if (disposed) return cleanup;
    markRuntimeWarm();

    const idle = async () => {
      await new Promise((r) => setTimeout(r, 0));
    };

    let locks = 0;
    let suiteActive = false;
    const lockables = () =>
      root.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        ".rail button, .rail select, .rail input, .rail textarea, .dock button, .lh select, .lh input, .swap, .tele button",
      );
    function applyLock() {
      const off = locks > 0 || suiteActive;
      lockables().forEach((e) => (e.disabled = off && !e.hasAttribute("data-keep")));
    }
    const lock = (on: boolean) => {
      locks += on ? 1 : -1;
      applyLock();
    };

    const uploadName = ["", ""];
    const versions = new Map<string, PolicyVersion>(manifest.versions.map((v) => [v.id, v]));
    const sel = [$<HTMLSelectElement>("selA"), $<HTMLSelectElement>("selB")];
    for (const s of sel) manifest.versions.forEach((v) => s.add(new Option(v.label, v.id)));
    sel[0].value = manifest.default;
    sel[1].value = (manifest.versions.find((v) => v.id !== manifest.default) ?? manifest.versions[0]).id;
    const linkedPolicies = parseShare(shell.routeSearch())?.policies;
    linkedPolicies?.forEach((id, i) => {
      if (id && versions.has(id)) sel[i].value = id;
    });
    const modelLabel = (i: number) =>
      sel[i].value === "upload" ? `Your model: ${uploadName[i]}` : sel[i].selectedOptions[0].text;
    const shortName = (i: number) => modelLabel(i).replace(/\s*\(.*\)\s*$/, "");

    async function assignModel(i: number) {
      if (sel[i].value === "upload") {
        const up = uploaded[i];
        if (up) await lanes[i].loadPolicy(up.bytes, up.name, false);
        $(`card${SLOT[i]}`).textContent = "Runs on your device only. Nothing is uploaded.";
        return;
      }
      const v = versions.get(sel[i].value)!;
      const bytes = await getPolicyBytes(v.file);
      if (disposed) return;
      await lanes[i].loadPolicy(bytes, v.file, false);
      if (disposed) return;
      $(`card${SLOT[i]}`).textContent = v.card ?? "";
    }

    function resetAll() {
      nextShove = 0;
      tele.reset();
      tele.setGoal(lanes[0].goalX);
      lanes.forEach((l, i) => {
        l.reset(speed);
        l.setAutoShove(autoEvery, shoveN);
        l.setMaxSim(maxSim);
        tele.push(i, 0, 0, 1);
      });
      setRunning(false);
      $("announce").textContent = "";
    }

    async function rebuild(which = [0, 1]) {
      setRunning(false);
      await idle();
      if (disposed) return;
      lock(true);
      try {
        await Promise.all(which.map((i) => assignModel(i)));
        if (disposed) return;
        await Promise.all(which.map((i) => lanes[i].build(challenge, speed)));
        if (disposed) return;
        resetAll();
        paintScenario();
      } finally {
        if (!disposed) lock(false);
      }
    }

    for (const i of [0, 1]) {
      const input = $<HTMLInputElement>(`file${SLOT[i]}`);
      input.onchange = async () => {
        const f = input.files?.[0];
        if (!f) return;
        const note = $("aiStatus");
        note.className = "note";
        note.textContent = "Checking the model...";
        try {
          const bytes = new Uint8Array(await f.arrayBuffer());
          await lanes[i].loadPolicy(bytes, f.name, true);
          uploaded[i] = { bytes, name: f.name };
          uploadName[i] = f.name;
          let opt = [...sel[i].options].find((o) => o.value === "upload");
          if (!opt) sel[i].add((opt = new Option("", "upload")));
          opt.text = "Your model: " + f.name;
          sel[i].value = "upload";
          note.textContent = `${f.name} loaded as robot ${SLOT[i]}. It runs on your device only.`;
          await rebuild([i]);
        } catch {
          note.className = "note err";
          note.textContent = `That file does not match the riglab policy format (${spec.observation.total} inputs, 12 outputs). See body/policy_spec.json.`;
        }
        input.value = "";
      };
      sel[i].onchange = () => void rebuild([i]);
    }

    $("swap").onclick = async () => {
      const picked = [sel[0].value, sel[1].value];
      [uploaded[0], uploaded[1]] = [uploaded[1], uploaded[0]];
      [uploadName[0], uploadName[1]] = [uploadName[1], uploadName[0]];
      for (const i of [0, 1]) {
        let o = [...sel[i].options].find((x) => x.value === "upload");
        if (uploadName[i]) {
          if (!o) sel[i].add((o = new Option("", "upload")));
          o.text = "Your model: " + uploadName[i];
        } else o?.remove();
      }
      sel[0].value = picked[1];
      sel[1].value = picked[0];
      await rebuild();
    };

    const scenarioLine = () =>
      `${cap1(describeChallenge(challenge))}, grip ${challenge.grip.toFixed(2)}, asked ${speed.toFixed(1)} m/s`;
    function paintScenario() {
      const g = lanes[0].goalX;
      $("flag").hidden = g === null;
      put("endLbl", g === null ? "Open ground" : `Finish, ${g.toFixed(1)} m`);
    }
    function paintStrip() {
      const simTime = getSimTime();
      const o = computeOutcome(lanes, simTime, running, shortName);
      put("headline", o.head);
      put("subline", o.sub);
      $("headline").dataset.tone = o.tone === "live" || o.tone === "level" ? "idle" : o.tone;
      put("scenarioLine", scenarioLine());
      lanes.forEach((_, i) => {
        const pill = $(`pill${SLOT[i]}`);
        let text = "",
          tone = "";
        if (o.lead === i && simTime) {
          text = o.final ? "Winner" : "Leading";
          tone = "win";
        } else if (o.final && o.lead === 1 - i) {
          text = "Behind";
          tone = "lose";
        }
        pill.hidden = !text;
        put(`pill${SLOT[i]}`, text);
        pill.dataset.tone = tone;
      });
      const g = lanes[0].goalX;
      const far = Math.max(0, ...lanes.map((l) => l.x));
      const scale = g ?? Math.max(4, Math.ceil(far + 1));
      if (g === null) put("endLbl", `Open ground, ${scale} m`);
      const w = Math.max(0, $("trk").clientWidth - 14);
      lanes.forEach((l, i) => {
        const k = Math.max(0, Math.min(1, l.x / scale));
        const tok = $(`tok${SLOT[i]}`);
        tok.style.left = `${k * w}px`;
        $(`fill${SLOT[i]}`).style.width = `${k * w}px`;
        tok.dataset.s = l.verdict ? "fell" : l.finishedAt !== null ? "done" : "";
      });
      if (o.final && !cache.get("announced")) {
        cache.set("announced", "1");
        $("announce").textContent = `${o.head}. ${o.sub}`;
      }
      if (!o.final) cache.delete("announced");
    }

    $("teleToggle").onclick = () => {
      const t = $("tele");
      const min = t.classList.toggle("min");
      $("teleToggle").textContent = min ? "Show charts" : "Hide charts";
      $("teleToggle").setAttribute("aria-expanded", String(!min));
      tele.draw();
    };
    $("export").onclick = () => {
      const simTime = getSimTime();
      const res = lanes.map(resOf);
      const o = computeOutcome(lanes, simTime, running, shortName);
      const report = {
        schema: 1,
        app: "riglab-compare",
        created: new Date().toISOString(),
        challenge: { ...challenge, speed_mps: speed },
        disturbance: { shove_n: shoveN, auto_shove_every_s: autoEvery || null },
        simulated_seconds: Number(simTime.toFixed(2)),
        headline: o.head,
        robots: lanes.map((_, i) => ({
          slot: SLOT[i],
          model: modelLabel(i),
          status: res[i].kind,
          time_s: Number(res[i].time.toFixed(2)),
          distance_m: Number(res[i].dist.toFixed(2)),
          fall_reason: res[i].reason ?? null,
        })),
      };
      downloadText(`riglab-compare-${Date.now().toString(36)}.json`, JSON.stringify(report, null, 1));
    };

    const shove = () => {
      if (!lanes.some((l) => !l.done)) return;
      if (!running) {
        pushBannerText = "Start run first";
        pushBannerUntil = performance.now() + 850;
        return;
      }
      const simTime = getSimTime();
      if (simTime < nextShove) {
        pushBannerText = `Cooldown ${(nextShove - simTime).toFixed(1)} s`;
        pushBannerUntil = performance.now() + 650;
        return;
      }
      lanes.forEach((l) => l.shove(shoveN, SHOVE_STEPS));
      nextShove = simTime + COOLDOWN_S;
      pushBannerText = "Shoved";
      pushBannerUntil = performance.now() + 550;
    };

    function setRate(r: number) {
      rate = r;
      const effective = bench.isActive() ? SUITE_RATE : r;
      lanes.forEach((l) => l.setRate(effective));
      document
        .querySelectorAll("#rateGrp button")
        .forEach((x) => x.setAttribute("aria-pressed", String(Number((x as HTMLElement).dataset.r) === r)));
    }

    function setLinked(on: boolean) {
      linked = on;
      $("link").setAttribute("aria-pressed", String(on));
    }

    let showChallengeFn: (changes?: string[]) => void = () => {};
    async function setChallenge(input: unknown, extra: string[] = []) {
      const cleaned = cleanChallenge(input, { unclamped });
      challenge = cleaned.challenge;
      speed = challenge.speed_mps;
      showChallengeFn([...extra, ...cleaned.changes]);
      await rebuild();
    }

    const bench = initCompareBench({
      lanes,
      getChallenge: () => challenge,
      getSpeed: () => speed,
      getRate: () => rate,
      setRate,
      getShoveN: () => shoveN,
      getAutoEvery: () => autoEvery,
      isRunning: () => running,
      setRunning,
      setMaxSim: (t) => {
        maxSim = t;
        lanes.forEach((l) => l.setMaxSim(t));
      },
      setChallenge,
      idle,
      applyLock: (active) => {
        suiteActive = active;
        applyLock();
      },
      modelLabel,
    });

    $("coachBtn").onclick = async () => {
      const mine = sel.findIndex((s) => s.value === "upload");
      const note = $("aiStatus");
      if (mine < 0) {
        note.textContent = "Load your .onnx on robot A or B first, then press How to improve.";
        return;
      }
      if (bench.isActive()) return;
      const host = $("coachBtn").closest<HTMLElement>(".app")!;
      const habits = await askHabits(host, shortName(mine));
      if (!habits || disposed) return;
      // always compare against our current default model
      const ours = 1 - mine;
      if (sel[ours].value !== manifest.default) {
        sel[ours].value = manifest.default;
        await rebuild([ours]);
      }
      const runs = await bench.measure();
      if (!runs || disposed) return;
      showReport(host, [shortName(0), shortName(1)], runs[0], runs[1], mine === 0 ? [habits, null] : [null, habits]);
    };

    const controls = initCompareControls({
      lanes,
      getChallenge: () => challenge,
      getUnclamped: () => unclamped,
      setUnclamped: (v) => {
        unclamped = v;
      },
      getSpeed: () => speed,
      setSpeed: (v) => {
        speed = v;
      },
      getShoveN: () => shoveN,
      setShoveN: (v) => {
        shoveN = v;
        lanes.forEach((l) => l.setAutoShove(autoEvery, shoveN));
      },
      setAutoEvery: (v) => {
        autoEvery = v;
        lanes.forEach((l) => l.setAutoShove(autoEvery, shoveN));
      },
      getShowScan: () => showScan,
      setShowScan: (v) => {
        showScan = v;
      },
      getLinked: () => linked,
      setLinked,
      setRate,
      setChallenge,
      onRunClick: () => {
        if (bench.isActive()) return;
        if (running) return setRunning(false);
        if (lanes.every((l) => l.done)) resetAll();
        setRunning(true);
      },
      onResetClick: () => !bench.isActive() && resetAll(),
      onShoveClick: shove,
      routeHref: (search) => shell.routeHref("compare", search),
      registerShortcuts: (handler, opts) => {
        const u = shell.registerShortcuts(handler, opts);
        unregShortcuts = u;
        return u;
      },
    });
    showChallengeFn = controls.showChallenge;

    function loop(now: number) {
      if (disposed) return;
      const lead = lanes[leader].frame(now, null);
      lanes.forEach((l, i) => i !== leader && l.frame(now, linked ? lead : null));
      paintStrip();
      tele.draw();
      if (!running && $("run").textContent !== runLabel()) $("run").textContent = runLabel();
      rafId = requestAnimationFrame(loop);
    }

    warmAi();
    const shared = challengeFromQuery(shell.routeSearch());
    if (shared) {
      unclamped = shared.unclamped;
      const cleaned = cleanChallenge(shared.raw, { unclamped });
      challenge = cleaned.challenge;
      speed = challenge.speed_mps;
      controls.showChallenge(cleaned.changes);
    } else {
      controls.showChallenge();
    }
    controls.setView("angle");
    await rebuild();
    if (disposed) return cleanup;
    setLinked(true);
    finishBoot();
    document.documentElement.dataset.ready = "1";
    rafId = requestAnimationFrame(loop);
    void feedPendingModel($<HTMLInputElement>("fileB"));
  } catch (err) {
    if (!disposed) {
      $("headline").textContent = "Failed to load Compare";
      $("subline").textContent = String(err);
    }
  }

  return cleanup;
}
