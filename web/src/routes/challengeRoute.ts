// Simulator route: one robot, any ground, custom course, room safety tab, crash log, replay & re-run.
import "../boot.css";
import "../styles/tool-chrome.css";
import "./challenge.css";

import type * as ortType from "onnxruntime-web/wasm";
import { bootMarkup } from "../bootMarkup.ts";
import { finishBoot, mountBoot, unmountBoot } from "../boot.ts";
import { getBaseAssets, getOrt, getPolicyBytes, isRuntimeWarm, type PolicyVersion } from "../runtime.ts";
import { renderToolBar, renderToolFooter, type RouteDispose, type Shell } from "../shell.ts";
import { PhysicsBody } from "../physicsBody.ts";
import { PolicyRunner } from "../policyRunner.ts";
import type { SensorPreset } from "../sensorModel.ts";
import { DEFAULT_CHALLENGE, PRESETS, challengeToQuery, cleanChallenge, type Challenge } from "../challenge.ts";
import { cleanCourse, proxyChallenge, type Course } from "../course.ts";
import { buildCourseWorld, type CourseWorld } from "../courseWorld.ts";
import { FootSlipTracker, buildCourseReport } from "../courseReport.ts";
import { REGRESSION_RATE } from "../courseRegression.ts";
import { CourseBuilder } from "../courseBuilder.ts";
import { buildWorld } from "../terrain.ts";
import { FallDetector, type Verdict } from "../fallDetector.ts";
import { warmAi } from "../askAi.ts";
import { type CrashRecord, type Frame } from "../crashLog.ts";
import { Telemetry } from "../compareCharts.ts";
import { createScanOverlay } from "../compareStage.ts";
import { ChallengeStage } from "../challengeStage.ts";
import { $, initChallengeControls } from "../challengeControls.ts";
import { parseShare, queryFor } from "../shareLink.ts";
import { initChallengeCrashUi, type ReplayState, type ScriptState } from "../challengeCrashUi.ts";
import { createChallengeTelemetry } from "../challengeTelemetry.ts";
import { mountRoomTab } from "../roomRun.ts";

function challengeHtml(shell: Shell): string {
  const compareHref = shell.routeHref("compare");
  return `${bootMarkup()}
    ${renderToolBar("challenge", shell)}

    <div class="app">
      <aside class="rail setup" aria-label="Challenge setup">
        <div class="rail-scroll">
          <div class="modebar" role="tablist" aria-label="Setup mode">
            <button type="button" role="tab" id="modeSingle" aria-selected="true" aria-controls="paneSingle">Single challenge</button>
            <button type="button" role="tab" id="modeCourse" aria-selected="false" aria-controls="paneCourse">Custom course</button>
            <button type="button" role="tab" id="modeRoom" aria-selected="false" aria-controls="paneRoom">Room safety</button>
          </div>
          <p class="lead" id="modeLead"></p>
          <div id="paneRoom" role="tabpanel" hidden></div>

          <div class="grp">
            <div class="grp-label"><span class="n">1</span>Choose the ground</div>

            <div id="paneSingle" role="tabpanel">
              <section>
                <h2>Start from a scenario</h2>
                <div class="stack">
                  <select id="preset" aria-label="Ready-made scenario"></select>
                  <details class="json sub">
                    <summary>Describe it or add a photo (AI)</summary>
                    <div class="stack" style="margin-top: 10px">
                      <textarea id="aiText" rows="2" maxlength="500" placeholder="e.g. six steep wet stairs going up" aria-label="Describe the ground"></textarea>
                      <div class="row2">
                        <label class="btn sm photo"><span id="aiPhotoLbl">Add photo</span><input id="aiPhoto" type="file" accept="image/*" aria-label="Photo of the ground" /></label><button id="aiAsk" class="btn sm solid" type="button">Build scenario</button>
                      </div>
                      <div id="aiPhotoWrap" class="photo-prev" hidden>
                        <img id="aiPhotoImg" alt="Uploaded terrain photo" />
                        <button id="aiPhotoClear" class="btn sm" type="button">Remove</button>
                      </div>
                      <p class="note">Photos are shrunk on your device before they are sent. Avoid people and private places.</p>
                    </div>
                  </details>
                  <p class="note" id="aiStatus" aria-live="polite"></p>
                  <p class="note" id="aiClamp" aria-live="polite"></p>
                </div>
              </section>

              <section>
                <h2>Or set the ground yourself</h2>
                <div class="stack">
                  <div class="chips tight" id="groundChips" role="group" aria-label="Ground type">
                    <button type="button" data-g="flat" aria-pressed="false">Flat</button><button type="button" data-g="stairs" aria-pressed="false">Stairs</button><button type="button" data-g="slope" aria-pressed="false">Slope</button><button type="button" data-g="mountain" aria-pressed="false">Mountain</button><button type="button" data-g="rough" aria-pressed="false">Rough</button>
                  </div>
                  <div class="chips" id="dirChips" role="group" aria-label="Direction">
                    <button type="button" data-d="up" aria-pressed="true">Up</button><button type="button" data-d="down" aria-pressed="false">Down</button>
                  </div>
                  <div class="stack" id="fields"></div>
                  <div id="seedRow" class="row2" style="align-items: end">
                    <label class="f" style="display: block"><span>Seed for the bumps</span><input id="seed" type="number" min="0" step="1" /></label><button id="newSeed" class="btn sm" type="button" style="flex: none; max-width: 104px">Shuffle</button>
                  </div>
                  <input id="note" type="text" maxlength="200" placeholder="Scenario note (optional)" aria-label="Note" />
                  <p class="note" id="changes" aria-live="polite"></p>
                </div>
              </section>
            </div>

            <div id="paneCourse" role="tabpanel" hidden>
              <section id="courseSection">
                <div class="stack">
                  <div id="courseModeBanner" class="course-banner" hidden>
                    <span>Course mode is on.</span>
                    <button id="courseExit" class="btn sm" type="button">Back to single challenge</button>
                  </div>

                  <h2>Start from</h2>
                  <select id="courseSelect" aria-label="Saved or preset courses"></select>
                  <div class="row2">
                    <button id="courseLoad" class="btn sm solid" type="button">Load</button>
                    <button id="courseNew" class="btn sm" type="button">New course</button>
                  </div>
                  <button id="courseFromChallenge" class="btn sm" type="button">Make a course from the current challenge</button>

                  <h2 class="gap">Course</h2>
                  <input id="courseName" type="text" maxlength="60" placeholder="Course name" aria-label="Course name" />
                  <div id="courseGripWrap"></div>
                  <canvas id="coursePreview" width="300" height="80" aria-label="Course side profile preview"></canvas>
                  <div id="courseRangeBadge" class="course-badge ok">Inside trained range</div>
                  <p class="note" id="courseLength" aria-live="polite"></p>
                  <p class="note" id="courseChanges" aria-live="polite"></p>

                  <h2 class="gap">Pieces, in order</h2>
                  <div class="stack" id="coursePieces"></div>
                  <div class="row2">
                    <select id="courseAddPieceType" aria-label="Piece type to add"></select>
                    <button id="courseAddPiece" class="btn sm" type="button" style="flex: none">Add piece</button>
                  </div>

                  <h2 class="gap">Wet patches</h2>
                  <div class="stack" id="coursePatches"></div>
                  <button id="courseAddPatch" class="btn sm" type="button">Add wet patch</button>

                  <details class="json sub">
                    <summary>Seed and note</summary>
                    <div class="stack" style="margin-top: 10px">
                      <div class="row2" style="align-items: end">
                        <label class="f" style="display: block"><span>Seed</span><input id="courseSeed" type="number" min="0" step="1" /></label>
                        <button id="courseNewSeed" class="btn sm" type="button" style="flex: none; max-width: 104px">New</button>
                      </div>
                      <input id="courseNote" type="text" maxlength="200" placeholder="Course note (optional)" aria-label="Course note" />
                    </div>
                  </details>

                  <button id="courseSave" class="btn sm solid" type="button">Save course</button>
                  <details class="json sub">
                    <summary>Export, import and delete</summary>
                    <div class="stack" style="margin-top: 10px">
                      <div class="row3">
                        <button id="courseExport" class="btn sm" type="button">Export JSON</button>
                        <button id="courseImport" class="btn sm" type="button">Import JSON</button>
                        <button id="courseCopy" class="btn sm" type="button">Copy JSON</button>
                      </div>
                      <button id="courseDelete" class="btn sm" type="button">Delete saved course</button>
                    </div>
                  </details>
                  <input type="file" id="courseImportFile" accept=".json,application/json" hidden />
                </div>
              </section>
            </div>
          </div>

          <div class="grp">
            <div class="grp-label"><span class="n">2</span>Tell the robot how to walk</div>
            <section>
              <div class="stack">
                <div class="f">
                  <label for="speed">Forward speed</label><output id="speedV">0.5 m/s</output><input id="speed" type="range" min="0" max="1" step="0.1" />
                </div>
                <div class="f">
                  <label for="turn">Turn rate</label><output id="turnV">0.0 rad/s</output><input id="turn" type="range" min="-0.5" max="0.5" step="0.1" value="0" />
                </div>
                <div class="row2" style="align-items: center">
                  <label class="chk"><input type="checkbox" id="stopOnFail" checked /> Stop at first fall</label><button id="voiceBtn" class="btn sm" type="button" hidden style="flex: none" title="Voice commands: faster, slower, stop, left, right, straight, shove, run, reset">Voice</button>
                </div>
                <p class="note" id="voiceStatus" aria-live="polite"></p>
              </div>
            </section>
          </div>

          <div class="grp">
            <div class="grp-label"><span class="n">3</span>Pick your view</div>
            <section>
              <div class="stack">
                <div class="chips tight" id="viewGrp" role="group" aria-label="Camera view">
                  <button type="button" data-v="angle" aria-pressed="true">Angle</button><button type="button" data-v="side" aria-pressed="false">Side</button><button type="button" data-v="chase" aria-pressed="false">Chase</button><button type="button" data-v="front" aria-pressed="false">Front</button><button type="button" data-v="top" aria-pressed="false">Top</button>
                </div>
                <label class="chk"><input type="checkbox" id="showScan" checked /> Show height scan rays (105)</label>
                <div class="row2">
                  <span class="note" style="align-self: center">Orbit with mouse or trackpad</span><button id="zoomOut" class="btn sm" type="button" aria-label="Zoom out" title="Zoom out (-)" style="flex: none; width: 36px">&minus;</button><button id="zoomIn" class="btn sm" type="button" aria-label="Zoom in" title="Zoom in (+)" style="flex: none; width: 36px">+</button>
                </div>
              </div>
            </section>
          </div>

          <div class="grp">
            <div class="grp-label"><span class="n dim">+</span>Advanced</div>
            <section class="adv">
              <details class="json sub">
                <summary>Sim-to-real test</summary>
                <div class="stack" style="margin-top: 10px">
                  <p class="note">Nudge the robot away from what it trained on.</p>
                  <div class="f">
                    <label for="simMass">Body mass</label><output id="simMassV">1.00&times;</output><input id="simMass" type="range" min="0.8" max="1.2" step="0.05" value="1" />
                  </div>
                  <div class="f">
                    <label for="simMotor">Motor strength</label><output id="simMotorV">1.00&times;</output><input id="simMotor" type="range" min="0.8" max="1.2" step="0.05" value="1" />
                  </div>
                  <div class="f">
                    <label for="simDelay">Sensor delay</label><output id="simDelayV">0 ms</output><input id="simDelay" type="range" min="0" max="40" step="20" value="0" />
                  </div>
                  <div class="f">
                    <label for="simSensors">Sensor realism</label>
                    <select id="simSensors">
                      <option value="ideal">Ideal (exact sim)</option>
                      <option value="noisy_sensors">Noisy sensors (IMU + depth + lag)</option>
                      <option value="hardware_est">Hardware est. (kinematic vel + fwd depth)</option>
                    </select>
                  </div>
                  <p id="simSensorNote" class="note"></p>
                </div>
              </details>

              <details class="json sub">
                <summary>Beyond the trained range</summary>
                <div class="stack" style="margin-top: 10px">
                  <label class="chk" title="Turn off the trained-range clamp to test terrain beyond what the policy trained on"><input type="checkbox" id="unclamped" /> Push past training (off-clamp)</label>
                  <p class="note">Normally values are limited to what the policy trained on. Tick this to test harder ground; expect falls.</p>
                </div>
              </details>

              <details class="json sub">
                <summary>Scenario as JSON</summary>
                <div class="stack" style="margin-top: 10px">
                  <textarea id="json" spellcheck="false" aria-label="Scenario JSON"></textarea>
                  <div class="row3">
                    <button id="loadJson" class="btn sm" type="button">Apply</button><button id="copyJson" class="btn sm" type="button">Copy</button><button id="shareLink" class="btn sm" type="button">Share link</button>
                  </div>
                  <p class="note" id="shareNote" aria-live="polite"></p>
                </div>
              </details>
            </section>
          </div>
        </div>
        <p class="keys">
          <span><kbd>Space</kbd> run</span><span><kbd>R</kbd> reset</span><span><kbd>S</kbd> shove</span><span><kbd>&larr;</kbd><kbd>&rarr;</kbd> steer</span><span><kbd>1</kbd>&ndash;<kbd>5</kbd> view</span><span><kbd>+</kbd><kbd>&minus;</kbd> zoom</span>
        </p>
      </aside>

      <main class="stage">
        <div class="arena">
          <div class="lh">
            <span class="tag" aria-hidden="true">R</span>
            <div class="who">
              <select id="policy" aria-label="Policy version"></select><small id="card"></small>
            </div>
            <button id="ghostBtn" class="btn sm" type="button" disabled title="Pin this run as a translucent ghost for the next policy run">Pin ghost</button><a id="openCompare" class="btn sm" href="${compareHref}" data-route="compare" title="Race two models side by side on this terrain">Race in Compare</a><span class="pill" id="pillState" hidden></span>
          </div>
          <div class="view" id="stage">
            <div class="hud" id="hud" data-tone="idle">
              <div class="st"><span class="dot"></span><span id="status">Loading...</span></div>
              <div class="why" id="why" hidden></div>
              <div class="clock"><span id="t_time">0.0</span><small>s</small><small id="t_left" hidden></small></div>
              <div class="mg">
                <div><span>Distance</span><b><i id="t_x" style="font-style: normal">0.00</i><em>m</em></b></div>
                <div><span>Speed</span><b><i id="t_speed" style="font-style: normal">0.00</i><em>m/s</em></b></div>
                <div><span>Upright</span><b id="t_upright">1.00</b></div>
                <div><span title="Torso origin height above ground (1.2 m robot stands at ~0.36 m)">Torso height</span><b><i id="t_height" style="font-style: normal">0.00</i><em>m</em></b></div>
              </div>
              <div class="feel">
                <div class="feel-row">
                  <div class="feel-hd"><span>Left leg</span><span id="slipL" class="slip-tag">SLIP</span></div>
                  <div class="feel-bar"><i id="effL"></i></div>
                </div>
                <div class="feel-row">
                  <div class="feel-hd"><span>Right leg</span><span id="slipR" class="slip-tag">SLIP</span></div>
                  <div class="feel-bar"><i id="effR"></i></div>
                </div>
              </div>
              <div class="prog"><i id="prog"></i></div>
            </div>
            <div class="push" id="push">Shoved</div>
          </div>
          <div class="dock" role="toolbar" aria-label="Run controls">
            <button id="run" class="go" type="button" data-on="false">Run policy</button>
            <button id="copyLink" type="button" title="Copy a link to this exact challenge or course, with the selected policy">Copy link</button>
            <button id="reset" type="button">Reset</button>
            <button id="shove" type="button">Shove</button>
            <span class="sep"></span>
            <div class="grp" id="rateGrp" role="group" aria-label="Playback speed">
              <button type="button" data-r="0.5" aria-pressed="false">0.5&times;</button><button type="button" data-r="1" aria-pressed="true">1&times;</button><button type="button" data-r="2" aria-pressed="false">2&times;</button><button type="button" data-r="4" aria-pressed="false">4&times;</button>
            </div>
          </div>
        </div>

        <section class="tele" id="tele" aria-label="Run telemetry">
          <div class="verdict">
            <p class="sc" id="scenarioLine"></p>
            <p class="sc" id="courseTelemetry" hidden></p>
            <h2 id="headline" data-tone="idle">Loading policy...</h2>
            <p id="subline"></p>
            <div class="acts">
              <button id="teleToggle" class="btn sm" type="button" aria-expanded="true">Hide charts</button>
            </div>
          </div>
          <div class="trk" id="trk" aria-hidden="true">
            <div class="lnr"><i id="fillA"></i><span class="tok" id="tokA">R</span></div>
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

      <aside class="rail log" aria-label="Crash log">
        <div class="rail-scroll">
          <section>
            <h2>Crash log <small id="crashCount"></small></h2>
            <div class="stack">
              <select id="crashList" size="6" aria-label="Saved crashes"></select>
              <div id="crashInfo" class="crash-card"></div>
              <div class="row3">
                <button id="watchCrash" class="btn sm solid" type="button">Watch</button><button id="rerunCrash" class="btn sm" type="button">Re-run</button><button id="deleteCrash" class="btn sm" type="button">Delete</button>
              </div>
              <button id="copyCrashLink" class="btn sm" type="button" style="width: 100%; margin-top: 6px" title="Same ground (or course) and policy. The shoves are not part of the link.">Copy link to this fall</button>
              <label class="chk"><input type="checkbox" id="slowmo" /> Watch in slow motion</label>
              <button id="rerunCourseCrashes" class="btn sm" type="button">Re-run all course crashes</button>
              <p class="note" id="regressionStatus" aria-live="polite"></p>
              <div id="regressionPanel" class="stack" hidden>
                <div id="regressionSummary" class="note" style="font-weight: 600"></div>
                <div id="regressionTableWrap" class="reg-wrap"></div>
                <div class="row2">
                  <button id="regressionCopy" class="btn sm" type="button">Copy JSON</button>
                  <button id="regressionDownload" class="btn sm" type="button">Download JSON</button>
                </div>
              </div>
            </div>
          </section>

          <section id="cloudTrain" aria-label="Train from the crash log">
            <h2>Train from these falls <span id="ctPill" class="pill">Idle</span></h2>
            <div class="ct-card">
              <p class="note">Sends the saved falls to a Kaggle GPU, trains the v1 policy further on them, and opens the result in Compare.</p>
              <label class="ct-field">Iterations <select id="ctIter"></select></label>
              <label class="ct-field">Password <input id="ctPass" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" /></label>
              <label class="chk"><input id="ctRemember" type="checkbox" /> Remember in this tab</label>
              <label class="chk"><input id="ctClear" type="checkbox" checked /> Remove these falls from the log once training starts, so the next run only trains on new ones</label>
              <button id="ctStart" class="btn solid" type="button" disabled>Start training</button>
              <button id="ctCheck" class="btn" type="button" hidden>Check job</button>
              <button id="ctRestore" class="btn" type="button" hidden>Put falls back in the log</button>
              <div id="ctStatus" class="ct-status" role="status" aria-live="polite"></div>
              <div id="ctDone" class="row2" hidden>
                <a id="ctOpen" class="btn sm solid" href="${compareHref}" data-route="compare">Open Compare</a><button id="ctDownload" class="btn sm" type="button">Download .onnx</button>
              </div>
              <p id="ctNote" class="note"></p>
            </div>
          </section>

          <section>
            <h2>Share falls</h2>
            <div class="stack">
              <div class="row3">
                <button id="exportCrashes" class="btn sm" type="button">Export</button><button id="importCrashes" class="btn sm" type="button">Import</button><button id="clearCrashes" class="btn sm" type="button">Clear all</button>
              </div>
              <input type="file" id="importFile" accept=".json,application/json" hidden />
              <p class="note">Falls are saved on this device. Export them to keep a copy or to train offline. Training from the card above removes the falls it uses from the log, so export first if you want to keep them.</p>
            </div>
          </section>
        </div>
      </aside>
    </div>

    ${renderToolFooter()}
    <p class="sr" id="announce" aria-live="polite"></p>`;
}

export async function mount(root: HTMLElement, shell: Shell): Promise<RouteDispose> {
  shell.setDocumentMeta(
    "riglab : Simulator, test the robot on any ground",
    "Describe a staircase, slope or rough ground and watch the riglab humanoid try to walk it, live in your browser.",
  );
  const warm = isRuntimeWarm();
  root.innerHTML = challengeHtml(shell);
  mountBoot(warm);

  let disposed = false;
  let urlTimer = 0;
  let body: PhysicsBody | undefined;
  let activeGhost: ReturnType<PhysicsBody["createGhost"]> | null = null;
  let session: ortType.InferenceSession | null = null;
  const ac = new AbortController();

  const stage = new ChallengeStage($("stage"), matchMedia("(prefers-reduced-motion: reduce)").matches);
  const telemetry = createChallengeTelemetry();
  const tele = new Telemetry($("cvDist"), $("cvUp"));
  const disposeRoomTab = mountRoomTab();

  // Wire left-panel mode tabs ("Single challenge" / "Custom course" / "Room safety")
  const tabs = { single: $("modeSingle"), course: $("modeCourse"), room: $("modeRoom") };
  const panes = { single: $("paneSingle"), course: $("paneCourse"), room: $("paneRoom") };
  const lead = $("modeLead");
  const banner = $("courseModeBanner");
  const LEAD: Record<"single" | "course" | "room", string> = {
    single: "Test the robot on one piece of ground. Pick a scenario below, or set the ground yourself.",
    course: "Chain several pieces of ground, with optional wet patches. Pick a course and press Load, or start a new one.",
    room: "Describe a room in a sentence and watch the robot walk through it.",
  };
  let currentTab: "single" | "course" | "room" | null = null;
  function showTab(mode: "single" | "course" | "room") {
    for (const k of ["single", "course", "room"] as const) {
      tabs[k].setAttribute("aria-selected", String(k === mode));
      panes[k].hidden = k !== mode;
    }
    lead.textContent = LEAD[mode];
    if (mode !== currentTab) {
      currentTab = mode;
      window.dispatchEvent(new CustomEvent("riglab:mode", { detail: { mode } }));
    }
  }
  tabs.single.addEventListener("click", () => {
    if (!banner.hidden) $("courseExit").click();
    showTab("single");
  });
  tabs.course.addEventListener("click", () => showTab("course"));
  tabs.room.addEventListener("click", () => {
    const ok = window.dispatchEvent(
      new CustomEvent("riglab:mode-request", { detail: { mode: "room" }, cancelable: true }),
    );
    if (ok) showTab("room");
    else lead.textContent = "Wait for the course re-run to finish, then open Room safety.";
  });
  const tabObserver = new MutationObserver(() => showTab(banner.hidden ? "single" : "course"));
  tabObserver.observe(banner, { attributes: true, attributeFilter: ["hidden"] });
  showTab(banner.hidden ? "single" : "course");

  let unregShortcuts: (() => void) | null = null;
  let crashUiDispose: (() => void) | null = null;

  const cleanup = async () => {
    disposed = true;
    window.clearTimeout(urlTimer);
    ac.abort();
    tabObserver.disconnect();
    unregShortcuts?.();
    crashUiDispose?.();
    await disposeRoomTab();
    unmountBoot();
    if (activeGhost) {
      activeGhost.dispose();
      activeGhost = null;
    }
    stage.dispose();
    body?.dispose();
    body = undefined;
    if (session) {
      await session.release();
      session = null;
    }
  };

  try {
    const [ort, { baseXml, spec, manifest }] = await Promise.all([getOrt(), getBaseAssets()]);
    if (disposed) return cleanup;

    const POLICY_DT = 0.02;
    const SHOVE_DECISIONS = 5;
    const SHOVE_FORCE_N = 120;
    const SHOVE_COOLDOWN_S = 1.0;
    const SAMPLE_EVERY = 5;
    const TRACE_SECONDS = 2;

    type Shove = { t: number; force_n: number };
    let currentPolicy!: PolicyVersion;
    const infer = async (obs: Float32Array) => {
      const s = session!;
      const result = await s.run({ [s.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]) });
      return result[s.outputNames[0]].data as Float32Array;
    };
    async function loadPolicy(v: PolicyVersion) {
      const bytes = await getPolicyBytes(v.file);
      if (disposed) return;
      const next = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] });
      if (disposed) {
        await next.release();
        return;
      }
      const prev = session;
      session = next;
      if (prev) void prev.release();
      currentPolicy = v;
      $("card").textContent = v.card ?? "";
      syncUrl();
    }

    function syncUrl() {
      window.clearTimeout(urlTimer);
      urlTimer = window.setTimeout(() => {
        if (disposed || !challenge || !currentPolicy) return;
        try {
          const q = queryFor({ course: activeCourse, challenge, unclamped, policy: currentPolicy.id });
          history.replaceState(null, "", shell.routeHref("challenge", q));
        } catch {
          // some browsers limit how often the address bar may change; the Share buttons still work
        }
      }, 250);
    }

    let runner!: PolicyRunner;
    let torsoId = 0;
    let challenge!: Challenge;
    let running = false;
    let rate = 1;
    let verdict: Verdict | null = null;
    let stopOnFail = true;
    let finishedAt: number | null = null;
    let goalX: number | null = null;
    let activeCourse: Course | null = null;
    let activeCourseWorld: CourseWorld | null = null;
    let timeLimit: number | null = null;
    let timedOutAt: number | null = null;
    let slipTracker: FootSlipTracker | null = null;
    let detector!: FallDetector;
    let busy = false;
    let owed = 0;
    let steps = 0;
    let shoveLeft = 0;
    let lastShove = -9;
    let nextShoveAllowed = 0;
    let shoves: Shove[] = [];

    let initialSpeed = 0.5;
    let turnRate = 0;
    let unclamped = false;
    let massScale = 1;
    let motorScale = 1;
    let sensorDelaySteps = 0;
    let sensorPreset: SensorPreset = "ideal";
    let showScan = true;
    let pushBannerText = "Shoved";
    let pushBannerUntil = 0;
    let speedChanges: { t: number; speed_mps: number }[] = [];
    let trace: Frame[] = [];
    let fullTrace: Frame[] = [];
    let pinnedGhost: { label: string; challengeKey: string; frames: Frame[] } | null = null;
    let scanOverlay: ReturnType<typeof createScanOverlay> | null = null;

    let replay: ReplayState | null = null;
    let script: ScriptState | null = null;
    let regressionRunning = false;
    let roomActive = false;

    const idle = async () => {
      while (busy) await new Promise((r) => setTimeout(r, 5));
    };
    const runLabel = () => {
      if (script && script.matched !== null) return "Done";
      if ((verdict && stopOnFail) || finishedAt !== null || timedOutAt !== null) return "Run again";
      return runner?.time > 0 ? "Resume" : "Run policy";
    };
    function setRunning(on: boolean) {
      running = on;
      const b = $<HTMLButtonElement>("run");
      b.textContent = on ? "Pause" : runLabel();
      b.dataset.on = String(on);
    }
    function syncScan() {
      if (scanOverlay && runner) scanOverlay.sync(runner.scanStarts, runner.scanHits, showScan);
    }
    const challengeKey = (c: Challenge) => JSON.stringify({ ...c, speed_mps: 0, note: "" });
    function updateGhostBtn() {
      const b = $<HTMLButtonElement>("ghostBtn");
      const sameTerrain = pinnedGhost && challenge && pinnedGhost.challengeKey === challengeKey(challenge);
      if (sameTerrain) {
        b.disabled = false;
        b.textContent = `Clear ghost (${pinnedGhost!.label})`;
      } else {
        b.disabled = fullTrace.length < 2;
        b.textContent = "Pin ghost";
      }
    }

    function resetRobot() {
      if (!body || !runner) return;
      setRunning(false);
      verdict = null;
      finishedAt = null;
      timedOutAt = null;
      detector.reset();
      owed = 0;
      steps = 0;
      shoveLeft = 0;
      lastShove = -9;
      nextShoveAllowed = 0;
      pushBannerUntil = 0;
      shoves = [];
      trace = [];
      fullTrace = [];
      speedChanges = [];
      initialSpeed = challenge.speed_mps;
      timeLimit = activeCourse && goalX !== null && initialSpeed >= 0.2 ? goalX / (0.5 * initialSpeed) + 3 : null;
      body.data.xfrc_applied.fill(0);
      runner.reset();
      slipTracker?.reset(body.data);
      runner.command[0] = challenge.speed_mps;
      runner.command[2] = turnRate;
      runner.sensorDelaySteps = sensorDelaySteps;
      runner.setSensorPreset(sensorPreset);
      body.redraw();
      syncScan();
      if (activeGhost && pinnedGhost?.frames.length) activeGhost.setPose(pinnedGhost.frames[0].q);
      updateGhostBtn();
      tele.reset();
      tele.setGoal(goalX);
      tele.push(0, 0, Math.max(0, body.data.qpos[0]), runner.status().upright);
      $("announce").textContent = "";
      telemetry.clearAnnounced();
    }

    function addCrash(v: Verdict) {
      if (!activeCourseWorld && !challenge) return;
      const round = (n: number) => Number(n.toFixed(4));
      const id = "crash-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      const baseRecord = {
        schema: 1 as const,
        id,
        created: new Date().toISOString(),
        policy: { id: currentPolicy.id, label: currentPolicy.label, file: currentPolicy.file },
        speed_changes: speedChanges.filter((c) => c.t <= v.time),
        shoves: shoves.filter((s) => s.t <= v.time),
        reason: v.reason,
        detail: v.detail,
        time: v.time,
        position: { x: v.x, y: v.y, z: v.z },
        last2s: trace.map((f) => ({ t: round(f.t), q: f.q.map(round) })),
      };
      let record: CrashRecord;
      if (activeCourse && activeCourseWorld) {
        const courseForRecord: Course = { ...activeCourse, speed_mps: initialSpeed };
        const pInfo = activeCourseWorld.pieceAt(v.x);
        const failingPieceIndex = pInfo
          ? pInfo.index
          : v.x < activeCourseWorld.pieces[0].x0
            ? 0
            : activeCourseWorld.pieces.length - 1;
        const challengeProxy = proxyChallenge(courseForRecord, failingPieceIndex, activeCourseWorld.gripAt(v.x).grip);
        const courseReport = buildCourseReport({
          course: courseForRecord,
          world: activeCourseWorld,
          verdict: v,
          scan: runner.lastScan(),
          slipMaxMps: slipTracker?.maxInLast2s(v.time) ?? null,
        });
        record = { ...baseRecord, challenge: challengeProxy, course: courseForRecord, course_report: courseReport };
      } else {
        record = { ...baseRecord, challenge: { ...challenge, speed_mps: initialSpeed } };
      }
      shell.crashes.add(record);
      crashUi.renderCrashList(record.id);
    }

    function lockControls() {
      const locked = script !== null || replay !== null;
      $<HTMLInputElement>("speed").disabled = locked;
      $<HTMLButtonElement>("shove").disabled = locked;
      $<HTMLInputElement>("stopOnFail").disabled = locked;
      $<HTMLButtonElement>("run").disabled = replay !== null;
    }

    async function loadChallenge(input: unknown, extraChanges: string[] = []) {
      setRunning(false);
      activeCourse = null;
      activeCourseWorld = null;
      script = null;
      replay = null;
      lockControls();
      const cleaned = cleanChallenge(input, { unclamped });
      challenge = cleaned.challenge;
      const world = buildWorld(baseXml, challenge);
      const next = await PhysicsBody.fromXml(world.xml, world.finish);
      if (disposed) {
        next.dispose();
        return;
      }
      await idle();
      if (activeGhost) {
        activeGhost.dispose();
        activeGhost = null;
      }
      if (body) body.dispose();
      body = next;
      body.setSimParams(massScale, motorScale);
      stage.decorateBody(next, challenge, world.goalX, world.spawnLift);
      scanOverlay = createScanOverlay(next.root);
      if (pinnedGhost && pinnedGhost.challengeKey === challengeKey(challenge)) activeGhost = next.createGhost();

      runner = new PolicyRunner(body.mujoco, body.model, body.data, spec, infer);
      runner.lift = world.spawnLift;
      goalX = world.goalX;
      slipTracker = null;
      detector = new FallDetector(body.mujoco, body.model, body.data);
      torsoId = body.bodyId("torso");
      resetRobot();
      controls.setCourseModeUi(false);
      courseBuilder.setCourseState(null);
      controls.showChallenge([...extraChanges, ...cleaned.changes]);
      telemetry.paintScenario(goalX);
      ($("openCompare") as HTMLAnchorElement).href = shell.routeHref(
        "compare",
        challengeToQuery(challenge, unclamped, { policies: [currentPolicy.id, ""] }),
      );
      syncUrl();
    }

    async function loadCourse(input: unknown) {
      setRunning(false);
      script = null;
      replay = null;
      lockControls();
      const cleaned = cleanCourse(input);
      const nextCourse = cleaned.course;
      const world = buildCourseWorld(baseXml, nextCourse);
      const next = await PhysicsBody.fromXml(world.xml, world.finish);
      if (disposed) {
        next.dispose();
        return;
      }
      activeCourse = nextCourse;
      activeCourseWorld = world;
      challenge = {
        ...DEFAULT_CHALLENGE,
        ground: "flat",
        speed_mps: activeCourse.speed_mps,
        grip: activeCourse.grip,
        seed: activeCourse.seed,
        note: activeCourse.name,
      };
      await idle();
      if (activeGhost) {
        activeGhost.dispose();
        activeGhost = null;
      }
      if (body) body.dispose();
      body = next;
      body.setSimParams(massScale, motorScale);
      const finishZ = world.pieces[world.pieces.length - 1]?.z1 ?? 0;
      stage.decorateBody(next, challenge, world.goalX, world.spawnLift, finishZ);
      scanOverlay = createScanOverlay(next.root);

      runner = new PolicyRunner(body.mujoco, body.model, body.data, spec, infer);
      runner.lift = world.spawnLift;
      goalX = world.goalX;
      slipTracker = new FootSlipTracker(body.mujoco, body.model);
      detector = new FallDetector(body.mujoco, body.model, body.data);
      torsoId = body.bodyId("torso");
      resetRobot();
      controls.setCourseModeUi(true);
      courseBuilder.setCourseState(activeCourse, cleaned.changes, cleaned.outside);
      controls.syncSpeed();
      $<HTMLTextAreaElement>("json").value = JSON.stringify(activeCourse, null, 2);
      telemetry.paintScenario(goalX);
      syncUrl();
    }

    const courseBuilder = new CourseBuilder({
      onLoadCourse: (course) => loadCourse(course),
      onExitCourse: () => loadChallenge(challenge),
      getCurrentChallenge: () => challenge,
    });

    const controls = initChallengeControls({
      stage,
      courseBuilder,
      getChallenge: () => challenge,
      getActiveCourse: () => activeCourse,
      getBody: () => body,
      getRunner: () => runner,
      getUnclamped: () => unclamped,
      getPolicyId: () => currentPolicy.id,
      setUnclamped: (v) => {
        unclamped = v;
      },
      getTurnRate: () => turnRate,
      setTurnRate: (v) => {
        turnRate = v;
      },
      setSimParams: (m, mo) => {
        massScale = m;
        motorScale = mo;
        body?.setSimParams(m, mo);
      },
      setSensorDelaySteps: (s) => {
        sensorDelaySteps = s;
        if (runner) runner.sensorDelaySteps = s;
      },
      setSensorPreset: (preset) => {
        sensorPreset = preset;
        if (runner) runner.setSensorPreset(preset);
      },
      setShowScan: (on) => {
        showScan = on;
        syncScan();
      },
      setStopOnFail: (on) => {
        stopOnFail = on;
      },
      setRate: (r) => {
        rate = r;
        document.querySelectorAll("#rateGrp button").forEach((b) =>
          b.setAttribute("aria-pressed", String(Number((b as HTMLElement).dataset.r) === r)),
        );
      },
      onSpeedChanged: (v) => {
        const t = Number(runner.time.toFixed(2));
        if (speedChanges.length && speedChanges[speedChanges.length - 1].t === t)
          speedChanges[speedChanges.length - 1].speed_mps = v;
        else speedChanges.push({ t, speed_mps: v });
      },
      loadChallenge,
      isRoomActive: () => roomActive,
      isRunning: () => running,
      toggleGhost: () => {
        if (!body) return;
        const key = challengeKey(challenge);
        if (pinnedGhost && pinnedGhost.challengeKey === key) {
          pinnedGhost = null;
          if (activeGhost) {
            activeGhost.dispose();
            activeGhost = null;
          }
          updateGhostBtn();
          return;
        }
        if (fullTrace.length < 2) return;
        const tag = verdict ? `fell ${verdict.time.toFixed(1)}s` : finishedAt !== null ? `done ${finishedAt.toFixed(1)}s` : `${runner.time.toFixed(1)}s`;
        pinnedGhost = { label: `${currentPolicy.id.split("-")[0]} ${tag}`, challengeKey: key, frames: fullTrace.map((f) => ({ t: f.t, q: [...f.q] })) };
        if (activeGhost) activeGhost.dispose();
        activeGhost = body.createGhost();
        activeGhost.setPose(pinnedGhost.frames[0].q);
        updateGhostBtn();
      },
      routeHref: (search) => shell.routeHref("challenge", search),
      registerShortcuts: (handler, opts) => {
        const u = shell.registerShortcuts(handler, opts);
        unregShortcuts = u;
        return u;
      },
    });

    const policySel = $<HTMLSelectElement>("policy");
    manifest.versions.forEach((v) => policySel.add(new Option(v.label, v.id)));
    policySel.value = manifest.default;
    policySel.onchange = async () => {
      const wasRunning = running;
      script = null;
      replay = null;
      lockControls();
      setRunning(false);
      await idle();
      await loadPolicy(manifest.versions.find((v) => v.id === policySel.value)!);
      resetRobot();
      if (wasRunning) setRunning(true);
    };

    const crashUi = initChallengeCrashUi({
      versions: manifest.versions,
      policySel,
      crashes: shell.crashes,
      routeHref: (search) => shell.routeHref("challenge", search),
      onOpenCompare: () => void shell.navigate("compare"),
      getCurrentPolicy: () => currentPolicy,
      loadPolicy,
      getChallenge: () => challenge,
      getActiveCourse: () => activeCourse,
      loadChallenge,
      loadCourse,
      setRunning,
      isRunning: () => running,
      idle,
      lockControls,
      setScript: (s) => {
        script = s;
      },
      setReplay: (r) => {
        replay = r;
      },
      clearVerdictState: () => {
        verdict = null;
        finishedAt = null;
        timedOutAt = null;
      },
      getRunSnapshot: () => ({ verdict, finishedAt, timedOutAt, x: body!.data.qpos[0], time: runner.time }),
      setRegressionRunning: (on) => {
        regressionRunning = on;
      },
      isRegressionRunning: () => regressionRunning,
    });
    crashUiDispose = crashUi.dispose;

    $("run").onclick = () => {
      if (replay || (script && script.matched !== null)) return;
      if (running) return setRunning(false);
      if (!script && ((verdict && stopOnFail) || finishedAt !== null || timedOutAt !== null)) resetRobot();
      setRunning(true);
    };
    $("reset").onclick = () => {
      script = null;
      replay = null;
      lockControls();
      resetRobot();
    };
    $("shove").onclick = () => {
      if (script || replay) return;
      if (!running) {
        pushBannerText = "Start run first";
        pushBannerUntil = performance.now() + 900;
        return;
      }
      if (shoveLeft > 0 || runner.time < nextShoveAllowed) {
        pushBannerText = `Cooldown ${Math.max(0.1, nextShoveAllowed - runner.time).toFixed(1)} s`;
        pushBannerUntil = performance.now() + 650;
        return;
      }
      shoveLeft = SHOVE_DECISIONS;
      lastShove = runner.time;
      nextShoveAllowed = runner.time + SHOVE_COOLDOWN_S;
      shoves.push({ t: Number(runner.time.toFixed(2)), force_n: SHOVE_FORCE_N });
      pushBannerText = "Shoved";
      pushBannerUntil = performance.now() + 550;
    };
    $("teleToggle").onclick = () => {
      const t = $("tele");
      const min = t.classList.toggle("min");
      $("teleToggle").textContent = min ? "Show charts" : "Hide charts";
      $("teleToggle").setAttribute("aria-expanded", String(!min));
      tele.draw();
    };

    function applyScript() {
      if (!script) return;
      const rec = script.record;
      const t = runner.time + 1e-6;
      while (script.speedIdx < rec.speed_changes.length && rec.speed_changes[script.speedIdx].t <= t) {
        const v = rec.speed_changes[script.speedIdx++].speed_mps;
        challenge.speed_mps = v;
        if (activeCourse) {
          activeCourse.speed_mps = v;
          courseBuilder.setSpeed(v);
        }
        runner.command[0] = v;
        controls.syncSpeed();
      }
      while (script.shoveIdx < rec.shoves.length && rec.shoves[script.shoveIdx].t <= t) {
        const sh = rec.shoves[script.shoveIdx++];
        shoveLeft = SHOVE_DECISIONS;
        lastShove = runner.time;
        shoves.push({ ...sh });
      }
    }

    async function catchUp() {
      if (!body) return;
      busy = true;
      try {
        while (running && !disposed && owed >= POLICY_DT) {
          owed -= POLICY_DT;
          if (script) applyScript();
          body.data.xfrc_applied[6 * torsoId] = shoveLeft > 0 ? SHOVE_FORCE_N : 0;
          if (shoveLeft > 0) shoveLeft--;
          slipTracker?.capturePrev(body.data);
          await runner.decide();
          if (disposed) return;
          slipTracker?.recordStep(body.model, body.data, runner.time, POLICY_DT);
          steps++;
          const qSnap = Array.from<number>(body.data.qpos.slice(0, body.model.nq));
          trace.push({ t: runner.time, q: qSnap });
          if (steps % 2 === 0 && fullTrace.length < 3000) fullTrace.push({ t: runner.time, q: qSnap });
          while (trace.length > 1 && trace[0].t < runner.time - TRACE_SECONDS - 1e-6) trace.shift();
          const s = runner.status();
          const hadVerdict = verdict !== null;
          const hadFinish = finishedAt !== null;
          if (!verdict) {
            verdict = detector.check(runner.time, s.upright, s.height, challenge.speed_mps);
            if (verdict && !script) addCrash(verdict);
          }
          if (goalX !== null && finishedAt === null && body.data.qpos[0] >= goalX) finishedAt = runner.time;
          const hadTimeout = timedOutAt !== null;
          if (activeCourse && !verdict && finishedAt === null && timedOutAt === null && timeLimit !== null && runner.time >= timeLimit) {
            timedOutAt = runner.time;
          }
          if (steps % SAMPLE_EVERY === 0 || (!hadVerdict && verdict) || (!hadFinish && finishedAt !== null) || (!hadTimeout && timedOutAt !== null)) {
            tele.push(0, runner.time, Math.max(0, body.data.qpos[0]), s.upright);
          }
          if (!hadVerdict && verdict) tele.end(0, verdict.time, "fell");
          else if (!hadFinish && !verdict && finishedAt !== null) tele.end(0, finishedAt, "done");
          else if (!hadTimeout && timedOutAt !== null) tele.end(0, timedOutAt, "fell");
          if (script && !script.regression && script.matched === null) {
            if (verdict) script.matched = verdict.reason === script.record.reason && Math.abs(verdict.time - script.record.time) < 0.05;
            else if (finishedAt !== null || runner.time > script.record.time + 3) script.matched = false;
          }
          if ((verdict && (stopOnFail || script)) || finishedAt !== null || timedOutAt !== null || (script && script.matched !== null)) {
            setRunning(false);
            body.data.xfrc_applied.fill(0);
          }
        }
        body.redraw();
        syncScan();
        updateGhostBtn();
      } catch (e) {
        setRunning(false);
        $("status").textContent = `ERROR: ${e}`;
        document.title = "ERROR";
      } finally {
        busy = false;
      }
    }

    warmAi();
    const link = parseShare(shell.routeSearch());
    const linkedPolicy = manifest.versions.find((v) => v.id === link?.policy);
    const startPolicy =
      linkedPolicy ?? manifest.versions.find((v) => v.id === manifest.default) ?? manifest.versions[0];
    await loadPolicy(startPolicy);
    if (disposed) return cleanup;

    policySel.value = startPolicy.id;
    stage.setView("angle");
    const linkNotes =
      link?.policy && !linkedPolicy
        ? [`this link asks for policy "${link.policy}", which is not in this app, so ${startPolicy.label} is used`]
        : [];
    if (link?.kind === "course") {
      try {
        await loadCourse(link.raw);
      } catch {
        await loadChallenge(PRESETS["Flat ground"], ["the course in this link could not be built, so flat ground is loaded"]);
        controls.presetSel.value = "Flat ground";
      }
    } else if (link) {
      unclamped = link.unclamped;
      await loadChallenge(link.raw, linkNotes);
    } else {
      await loadChallenge(PRESETS["Flat ground"]);
      controls.presetSel.value = "Flat ground";
    }
    if (disposed) return cleanup;

    (window as unknown as { __app: unknown }).__app = {
      get runner() { return runner; },
      get body() { return body; },
      get challenge() { return challenge; },
      get activeCourse() { return activeCourse; },
      get activeCourseWorld() { return activeCourseWorld; },
      get shoves() { return shoves; },
      get verdict() { return verdict; },
      get finishedAt() { return finishedAt; },
      get timedOutAt() { return timedOutAt; },
      get timeLimit() { return timeLimit; },
      get detector() { return detector; },
      get goalX() { return goalX; },
      get policy() { return currentPolicy; },
      get crashes() { return shell.crashes.list(); },
      get script() { return script; },
      get replay() { return replay; },
      loadCourse,
      watchCrash: crashUi.watchCrash,
      rerunCrash: crashUi.rerunCrash,
      addCrash,
      exportText: () => shell.crashes.exportText(),
    };

    window.addEventListener(
      "riglab:mode-request",
      (e) => {
        if (regressionRunning) e.preventDefault();
      },
      { signal: ac.signal },
    );
    window.addEventListener(
      "riglab:mode",
      (e) => {
        roomActive = (e as CustomEvent<{ mode: string }>).detail.mode === "room";
        if (roomActive) {
          setRunning(false);
          replay = null;
        }
      },
      { signal: ac.signal },
    );

    let last = performance.now();
    stage.renderer.setAnimationLoop((now) => {
      if (disposed || !body) return;
      const dt = (now - last) / 1000;
      last = now;
      if (roomActive) return;
      if (running && !busy) {
        const k = regressionRunning ? REGRESSION_RATE : rate;
        owed = Math.min(owed + dt * k, 0.1 * k);
        void catchUp();
      }
      if (replay) {
        const first = replay.frames[0].t;
        const elapsed = first + ((now - replay.startedAt) / 1000) * replay.rate;
        let k = 0;
        while (k < replay.frames.length - 1 && replay.frames[k + 1].t <= elapsed) k++;
        body.data.qpos.set(replay.frames[k].q);
        body.data.qvel.fill(0);
        body.mujoco.mj_forward(body.model, body.data);
        body.redraw();
      }
      if (activeGhost && pinnedGhost?.frames.length && !replay) {
        const frames = pinnedGhost.frames;
        let k = 0;
        while (k < frames.length - 1 && frames[k + 1].t <= runner.time) k++;
        activeGhost.setPose(frames[k].q);
      }
      telemetry.paintUi({
        body,
        runner,
        challenge,
        activeCourse,
        activeCourseWorld,
        courseBuilder,
        running,
        stopOnFail,
        verdict,
        finishedAt,
        timedOutAt,
        timeLimit,
        goalX,
        shoves,
        lastShove,
        pushBannerText,
        pushBannerUntil,
        replay,
        script,
        runLabel: runLabel(),
      });
      tele.draw();
      stage.renderFrame(now, body.data.qpos);
    });

    finishBoot();
    document.documentElement.dataset.ready = "1";
  } catch (err) {
    if (!disposed) {
      $("status").textContent = `ERROR: ${err}`;
    }
  }

  return cleanup;
}
