import { parseRoomLink, roomQuery } from "./roomShare.ts";
import { copyText } from "./shareLink.ts";
import { mapPanel } from "./roomMapUi.ts";
// Room safety tab: type a sentence, get a room with people walking in it, watch the v1 humanoid walk to
// the goal with the NAIVE or the CAREFUL pilot, run 20 seeded variations with both, read the report and
// replay the worst run. This file builds the tab's panels, loads the policy, runs the loop, and
// undoes ALL of it in dispose(): the animation loop, the key handler, the WebGL view, the MuJoCo model,
// the policy session and every element it added.
//
// It never reads or writes the crash log (crashLog.ts is not imported): falls in a room are only shown here.
import { ResilientPolicySession, type OrtBackend } from "./ortEp.ts";
import type { PolicySpec } from "./policyRunner.ts";
import { EXAMPLE_SENTENCE, describeSpec, parseRoomSentence, plural, type FurnitureKind, type RoomSpec } from "./roomSpec.ts";
import { readRoom, type RoomRead } from "./roomAi.ts";
import { POLICIES, coverageNotes, describeRun, plainReading, reportLimits, reportRows, reportText, runBatch, summarize, worstRun, type RunResult } from "./roomBatch.ts";
import { PLACE_LABEL, describeFloors, placeOf, slabZ } from "./roomFloors.ts";
import { buildLayout } from "./roomLayout.ts";
import type { PolicyName } from "./roomPilot.ts";
import { POLICY_DT, RoomSim, type Recording } from "./roomSim.ts";
import { ROOM_VIEWS, RoomView, type RoomViewName } from "./roomView.ts";
import "./room.css";

export type RoomApp = { dispose(): Promise<void> };

const base = import.meta.env.BASE_URL;
const RATES = [1, 2, 4, 8];
const SEED_RUNS = 40; // 20 seeds x 2 pilots
const VIEW_LABEL: Record<RoomViewName, string> = { room: "Room", top: "Top", chase: "Chase" };

type El = HTMLElement;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (string | Node)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const k of kids) e.append(k);
  return e;
}

export async function startRoomApp(onEp?: (info: { backend: OrtBackend }) => void, search = ""): Promise<RoomApp> {
  const mount = document.getElementById("paneRoom") as El;
  const setupRail = document.querySelector(".rail.setup") as El;
  const stageMain = document.querySelector("main.stage") as El;
  const appGrid = document.querySelector(".app") as El;
  const announce = document.getElementById("announce") as El | null;

  let disposed = false;
  let busy = false; // a decision is in flight
  let building = 0; // newest build wins
  let running = false;
  let rate = 1;
  let owed = 0;
  let spec: RoomSpec = { ...parseRoomSentence(EXAMPLE_SENTENCE).spec, walls: true };
  let seed = 1;
  let read: RoomRead | null = null;
  let builtSentence = EXAMPLE_SENTENCE;
  let example = true; // the room shown before the person has typed anything
  let sim: RoomSim | null = null;
  let view: RoomView | null = null;
  let session: ResilientPolicySession | null = null;
  let loaded: { baseXml: string; policySpec: PolicySpec } | null = null;
  let raf = 0;
  let last = performance.now();
  let livePolicy: PolicyName = "naive";
  let batchBusy = false; // the 20-variation test is running
  let batchStop = false;
  let results: RunResult[] = [];
  let reportRoom: { spec: RoomSpec; sentence: string } | null = null;
  /** Replaying a recorded run: `sim` is then a RoomSim that is only posed, never stepped. */
  let replay: { run: RunResult; pos: number; playing: boolean } | null = null;

  // ---------------------------------------------------------------- left pane
  mount.textContent = "";
  mount.classList.add("room-pane");
  const text = h("textarea", { id: "roomText", rows: "3", maxlength: "500", "aria-label": "Describe the room", placeholder: EXAMPLE_SENTENCE });
  text.value = EXAMPLE_SENTENCE;
  const buildBtn = h("button", { id: "roomBuild", type: "button", class: "btn solid" }, "Build room");
  const exampleBtn = h("button", { type: "button", class: "btn sm" }, "Example");
  const readerNote = h("p", { class: "note", "aria-live": "polite" });
  const changesList = h("ul", { class: "room-list" });
  const seedInput = h("input", { id: "roomSeed", type: "number", min: "1", max: "9999", step: "1", value: "1", "aria-label": "Layout seed" });
  const nextBtn = h("button", { type: "button", class: "btn sm" }, "Another layout");
  const polNaive = h("input", { type: "radio", name: "roomPolicy", value: "naive", checked: "" });
  const polCareful = h("input", { type: "radio", name: "roomPolicy", value: "careful" });
  const batchBtn = h("button", { type: "button", class: "btn solid" }, "Run 20 variations");
  const batchCancel = h("button", { type: "button", class: "btn sm", hidden: "" }, "Cancel");
  const batchNote = h("p", { class: "note", "aria-live": "polite" });
  const pathChk = h("input", { type: "checkbox", checked: "" });
  const scanChk = h("input", { type: "checkbox", checked: "" });
  const wallsChk = h("input", { type: "checkbox", checked: "" });
  wallsChk.onchange = () => {
    spec = { ...spec, walls: wallsChk.checked };
    void rebuild();
  };
  const f2WidthIn = h("input", { id: "roomF2W", type: "number", min: "2", max: "24", step: "0.1", placeholder: "auto", "aria-label": "2nd floor width (m)" });
  const f3WidthIn = h("input", { id: "roomF3W", type: "number", min: "2", max: "24", step: "0.1", placeholder: "auto", "aria-label": "3rd floor width (m)" });
  const f2WidthRow = h("div", { class: "room-row", hidden: "" }, h("label", { for: "roomF2W" }, "2nd floor width (m)"), f2WidthIn);
  const f3WidthRow = h("div", { class: "room-row", hidden: "" }, h("label", { for: "roomF3W" }, "3rd floor width (m)"), f3WidthIn);

  function syncFloorWidthUi() {
    f2WidthRow.hidden = spec.floors.length < 1;
    f3WidthRow.hidden = spec.floors.length < 2;
    f2WidthIn.value = spec.floors[0]?.width_m ? String(spec.floors[0].width_m) : "";
    f3WidthIn.value = spec.floors[1]?.width_m ? String(spec.floors[1].width_m) : "";
  }

  mount.append(
    h("section", {}, h("h2", {}, "Describe the room"), text, h("div", { class: "room-row" }, buildBtn, exampleBtn), readerNote, changesList),
    h(
      "section",
      {},
      h("h2", {}, "Layout"),
      h("div", { class: "room-row" }, h("label", { for: "roomSeed" }, "Seed"), seedInput, nextBtn),
      f2WidthRow,
      f3WidthRow,
      h("p", { class: "note" }, "The same sentence and seed always make the same room, with the people walking the same way."),
      h("div", { class: "room-row" }, h("label", { class: "chk" }, pathChk, "Show free path")),
      h("div", { class: "room-row" }, h("label", { class: "chk" }, scanChk, "Show height scan")),
      h("div", { class: "room-row" }, h("label", { class: "chk" }, wallsChk, "Inside walls")),
    ),
    mapPanel((map) => {
      if (batchBusy) return;
      // house plans keep the people; a maze is the robot alone
      spec = { ...spec, map, floors: [], route: [0], people: map.kind === "maze" ? 0 : spec.people, peopleByFloor: [null, null, null], countsByFloor: null, size_a_m: map.nx * 0.3, size_b_m: map.ny * 0.3, counts: { table: 0, chair: 0, sofa: 0, shelf: 0, plant: 0, box: 0 } };
      syncFloorWidthUi();
      void rebuild();
    }),
    h(
      "section",
      {},
      h("h2", {}, "Pilot to watch"),
      h("div", { class: "room-row", role: "radiogroup", "aria-label": "Pilot to watch" }, h("label", { class: "chk" }, polNaive, "NAIVE"), h("label", { class: "chk" }, polCareful, "CAREFUL")),
      h("p", { class: "note" }, "NAIVE follows the free path and ignores people. CAREFUL does the same, but slows from 3 m and stops at 1.2 m for a person in front of it."),
    ),
    h(
      "section",
      {},
      h("h2", {}, "Safety test"),
      h("p", { class: "note" }, "Runs this room as 20 seeded variations (seeds 1 to 20) with both pilots on the same layouts and the same walking people. Takes a minute or two."),
      h("div", { class: "room-row" }, batchBtn, batchCancel),
      batchNote,
    ),
    h(
      "section",
      {},
      h(
        "details",
        {},
        h("summary", {}, "What this model does"),
        h(
          "ul",
          { class: "room-list" },
          h("li", {}, "The robot is the v1 policy. It is only given a forward speed (0 to 1.0 m/s) and a turn rate (-0.5 to 0.5 rad/s)."),
          h("li", {}, "Its height scan sees the floor only, never furniture or people."),
          h("li", {}, "The robot's arms collide with nothing in this model."),
          h("li", {}, "People are kinematic: they never yield, so a touch can push the robot hard."),
          h("li", {}, "Furniture is solid boxes at real-world size. People are capsules that never react to the robot."),
          h("li", {}, "Falls here are not saved to the crash log."),
        ),
      ),
    ),
  );

  const shared = parseRoomLink(search);
  if (shared) {
    ({ spec, seed } = shared);
    example = false;
    builtSentence = shared.sentence;
    text.value = shared.sentence;
    seedInput.value = String(seed);
    wallsChk.checked = !!spec.walls;
    livePolicy = shared.careful ? "careful" : "naive";
    (shared.careful ? polCareful : polNaive).checked = true;
    syncFloorWidthUi();
    readerNote.textContent = "Opened from a shared link.";
  }

  // ---------------------------------------------------------------- centre
  const root = h("div", { class: "room-root" });
  const stageEl = h("div", { class: "view", id: "roomView" });
  const hud = h("div", { class: "hud room-hud", "data-tone": "idle" });
  const stText = h("span", {}, "Loading...");
  const whyEl = h("div", { class: "room-why" });
  const kv: Record<string, HTMLElement> = {};
  const kvLabel: Record<string, HTMLElement> = {};
  const kvBox = h("div", { class: "room-kv" });
  for (const [key, label] of [
    ["time", "Time"],
    ["goal", "To the goal"],
    ["where", "Where"],
    ["speed", "Speed command"],
    ["turn", "Turn command"],
    ["caution", "Pilot"],
    ["people", "Touches: people"],
    ["furn", "Touches: furniture/walls"],
    ["gap", "Closest person"],
  ] as const) {
    kv[key] = h("b", {}, "-");
    kvLabel[key] = h("span", {}, label);
    kvBox.append(kvLabel[key], kv[key]);
  }
  hud.append(h("div", { class: "st" }, h("span", { class: "dot" }), stText), kvBox, whyEl);

  const runBtn = h("button", { type: "button", class: "go", "data-on": "false" }, "Run");
  const resetBtn = h("button", { type: "button" }, "Reset");
  const rateBtns = RATES.map((r) => h("button", { type: "button", "data-r": String(r), "aria-pressed": String(r === rate) }, `${r}\u00d7`));
  const viewBtns = ROOM_VIEWS.map((v) => h("button", { type: "button", "data-v": v, "aria-pressed": String(v === "room") }, VIEW_LABEL[v]));
  const scrub = h("input", { type: "range", class: "room-scrub", min: "0", max: "1", step: "1", value: "0", "aria-label": "Replay position", hidden: "" });
  const exitReplayBtn = h("button", { type: "button", hidden: "" }, "Back to live");
  const linkBtn = h("button", { type: "button", title: "Copy a link to this room, layout and pilot" }, "Copy link");
  linkBtn.onclick = async () => {
    const q = roomQuery({ spec, seed, careful: livePolicy === "careful", sentence: builtSentence });
    const url = `${location.origin}${base}${q}#/challenge`;
    const ok = await copyText(url);
    linkBtn.textContent = ok ? "Link copied" : "Copy failed";
    if (!ok) readerNote.textContent = `Copy this link by hand: ${url}`;
    window.setTimeout(() => (linkBtn.textContent = "Copy link"), 1800);
  };
  const dock = h("div", { class: "dock", role: "toolbar", "aria-label": "Room run controls" }, runBtn, resetBtn, scrub, exitReplayBtn, h("span", { class: "sep" }), ...rateBtns, h("span", { class: "sep" }), ...viewBtns, h("span", { class: "sep" }), linkBtn);
  stageEl.append(hud, dock);

  const info = h("div", { class: "room-info" });
  const report = h("div", { class: "room-report", hidden: "" });
  const bottom = h("div", { class: "room-bottom" }, info, report); // one scrolling area, so the view keeps most of the height
  root.append(stageEl, bottom);

  setupRail.classList.add("room-on");
  appGrid.classList.add("room-on");
  stageMain.classList.add("room-on");
  stageMain.append(root);

  // ---------------------------------------------------------------- helpers
  const say = (s: string) => {
    if (announce) announce.textContent = s;
  };
  const setTone = (tone: string, label: string) => {
    hud.dataset.tone = tone;
    stText.textContent = label;
  };

  function renderInfo() {
    info.textContent = "";
    if (!sim) return;
    const l = sim.layout;
    info.append(h("p", { class: "room-title" }, `${describeSpec(l.spec)} (seed ${l.seed})`));
    const placed = Object.entries(l.placed)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${n} ${n > 1 ? plural(k as FurnitureKind) : k}`)
      .join(", ");
    info.append(h("p", {}, `Placed: ${placed || "no furniture"}; ${sim.crowd.people.length} ${sim.crowd.people.length === 1 ? "person" : "people"} walking. ${sim.explorer ? "The robot does not know the way out." : `Free path ${sim.path.length.toFixed(1)} m.`} Time limit ${sim.timeLimit.toFixed(0)} s.`));
    for (const n of l.notes) info.append(h("p", { class: "note warn" }, n));
    if (sim.crowd.people.length < l.spec.people) info.append(h("p", { class: "note warn" }, `Only ${sim.crowd.people.length} of ${l.spec.people} people fit in this room.`));
    if (l.floors) {
      const gf = l.goalFloor === 0 ? "ground" : l.goalFloor === 1 ? "second" : "third";
      info.append(h("p", {}, `${describeFloors(l.floors).replace(/^./, (c) => c.toUpperCase())}. The goal is on the ${gf} floor. People stay on their own floor.`));
    }
    info.append(h("p", {}, livePolicy === "naive" ? "Watching NAIVE: it follows the free path and ignores people." : "Watching CAREFUL: it follows the free path and slows or stops for people in front of it."));
  }

  function renderReplayInfo() {
    info.textContent = "";
    if (!replay) return;
    const r = replay.run;
    info.append(h("p", { class: "room-title" }, `Replay: ${describeRun(r)}`));
    const events = [
      ...r.collisions.map((c) => ({ t: c.t, text: `${c.t.toFixed(1)} s: touched ${c.label}${c.kind === "person" ? "" : " (" + c.kind + ")"}, robot ${c.moving ? "moving" : "standing"} (${c.speed.toFixed(2)} m/s)` })),
      ...r.nearMisses.map((n) => ({ t: n.t, text: `${n.t.toFixed(1)} s: near-miss with person ${n.person + 1}, closest ${n.gap.toFixed(2)} m` })),
    ].sort((a, b) => a.t - b.t);
    if (r.outcome === "fell") events.push({ t: r.time, text: `${r.time.toFixed(1)} s: fell (${r.why})` });
    const box = h("div", { class: "room-events" });
    for (const e of events.slice(0, 40)) {
      const b = h("button", { type: "button", class: "btn sm" }, e.text);
      b.onclick = () => {
        if (!replay) return;
        replay.pos = Math.max(0, (e.t - 1) * 25);
        replay.playing = true;
        setRunning(true);
      };
      box.append(b);
    }
    if (events.length > 40) box.append(h("p", { class: "note" }, `${events.length - 40} more events not listed.`));
    if (!events.length) box.append(h("p", { class: "note" }, "No touches or near-misses in this run."));
    info.append(box);
  }

  function renderReader() {
    readerNote.textContent = "";
    readerNote.classList.remove("warn");
    changesList.textContent = "";
    if (!read) {
      if (example) readerNote.textContent = "This is an example room. Type your own sentence and press Build room.";
      return;
    }
    if (read.source === "ai") readerNote.textContent = "Read by the AI. Positions are chosen by code, not by the AI.";
    else {
      readerNote.textContent = `Read by the built-in rules${read.why ? ` (${read.why})` : ""}.`;
      readerNote.classList.add("warn");
    }
    for (const c of read.changes) changesList.append(h("li", {}, c));
  }

  function setRunning(on: boolean) {
    running = on;
    runBtn.dataset.on = String(on);
    runBtn.textContent = on ? "Pause" : replay ? "Play" : sim && sim.outcome !== "running" ? "Run again" : sim && sim.time > 0 ? "Resume" : "Run";
  }

  async function idle() {
    while (busy || batchBusy) await new Promise((r) => setTimeout(r, 5));
  }

  function makeInfer() {
    const s = session!;
    return (obs: Float32Array) => s.run(obs);
  }

  /** Show or hide the controls that only make sense while replaying a recorded run. */
  function setReplayUi(on: boolean) {
    scrub.hidden = !on;
    exitReplayBtn.hidden = !on;
    resetBtn.hidden = on;
    scanChk.disabled = on;
    view?.setScanVisible(!on && scanChk.checked);
  }

  /** (Re)build the room from `spec` and `seed`. The newest call wins. */
  async function rebuild() {
    if (!loaded || !session || disposed) return;
    const mine = ++building;
    if (batchBusy) return; // controls are disabled during a batch; this is only a safety net
    replay = null;
    setReplayUi(false);
    setRunning(false);
    setTone("idle", "Building the room...");
    await idle();
    if (disposed || mine !== building) return;
    const old = sim;
    sim = null;
    old?.dispose();
    const layout = buildLayout(spec, seed);
    let next: RoomSim;
    try {
      next = await RoomSim.create({ baseXml: loaded.baseXml, spec: loaded.policySpec, infer: makeInfer(), layout, nPeople: spec.people, seed, policy: livePolicy });
    } catch (e) {
      console.error("room build:", e);
      setTone("fell", "Could not build");
      whyEl.textContent = "The room could not be built (see the browser console).";
      return;
    }
    if (disposed || mine !== building) {
      next.dispose();
      return;
    }
    sim = next;
    view?.setSim(next);
    owed = 0;
    setRunning(false);
    renderInfo();
    paint();
    say(`Room ready: ${describeSpec(spec)}.`);
  }

  async function buildFromText() {
    const t = text.value.trim();
    if (!t) {
      readerNote.textContent = "Type a sentence first.";
      return;
    }
    buildBtn.disabled = true;
    readerNote.textContent = "Reading the sentence...";
    try {
      read = await readRoom(t);
      if (disposed) return;
      example = false;
      builtSentence = t;
      spec = { ...read.spec, walls: wallsChk.checked };
      syncFloorWidthUi();
      renderReader();
      await rebuild();
    } finally {
      buildBtn.disabled = false;
    }
  }

  /** The "Where" row only means something when there is a second floor. */
  function showWhere(on: boolean) {
    kv.where.hidden = !on;
    kvLabel.where.hidden = !on;
  }

  function paintReplay() {
    if (!sim || !replay) return;
    const r = replay.run;
    const rec = r.rec;
    const k = Math.min(rec.count - 1, Math.floor(replay.pos));
    const t = rec.data[k * rec.stride];
    const q = (i: number) => rec.data[k * rec.stride + 1 + i];
    kv.time.textContent = `${t.toFixed(1)} s`;
    const gz = slabZ(sim.layout.floors, sim.layout.goalFloor) + 0.355;
    kv.goal.textContent = `${Math.hypot(sim.layout.goal.x - q(0), sim.layout.goal.y - q(1), gz - q(2)).toFixed(1)} m`;
    showWhere(!!sim.layout.floors);
    kv.where.textContent = PLACE_LABEL[placeOf(sim.layout.floors, { x: q(0), y: q(1) }, q(2) - 0.355)];
    kv.speed.textContent = "-";
    kv.turn.textContent = "-";
    kv.caution.textContent = r.policy.toUpperCase();
    const seen = r.collisions.filter((c) => c.t <= t);
    const ppl = seen.filter((c) => c.kind === "person");
    kv.people.textContent = `${ppl.length} (${ppl.filter((c) => c.moving).length} moving)`;
    kv.furn.textContent = `${seen.length - ppl.length} (${seen.filter((c) => c.kind !== "person" && c.moving).length} moving)`;
    kv.gap.textContent = Number.isFinite(r.minGap) ? `${r.minGap.toFixed(2)} m (whole run)` : "no people";
    scrub.max = String(rec.count - 1);
    if (document.activeElement !== scrub) scrub.value = String(k);
    const atEnd = k >= rec.count - 1;
    setTone(atEnd ? (r.outcome === "arrived" ? "done" : "fell") : "run", atEnd ? (r.outcome === "arrived" ? "Replay: reached the goal" : r.outcome === "fell" ? "Replay: fell" : "Replay: timed out") : `Replay: ${r.policy.toUpperCase()} seed ${r.seed}`);
    whyEl.textContent = atEnd && r.outcome === "fell" ? r.why : "";
  }

  function paint() {
    if (replay) return paintReplay();
    if (!sim) return;
    const s = sim;
    kv.caution.textContent = s.policy === "naive" ? "NAIVE" : s.caution.person >= 0 && s.caution.limit < 1 ? `CAREFUL: ${s.caution.limit === 0 ? "stopped" : "slowing"} for person ${s.caution.person + 1} (${s.caution.dist.toFixed(1)} m)` : "CAREFUL";
    kv.time.textContent = `${s.time.toFixed(1)} s`;
    kv.goal.textContent = `${s.distanceToGoal.toFixed(1)} m`;
    showWhere(!!s.layout.floors);
    kv.where.textContent = PLACE_LABEL[s.place];
    kv.speed.textContent = `${s.last.speed.toFixed(2)} m/s`;
    kv.turn.textContent = `${s.last.turn.toFixed(2)} rad/s`;
    const col = s.monitor.collisions;
    const ppl = col.filter((c) => c.kind === "person");
    const oth = col.filter((c) => c.kind !== "person");
    kv.people.textContent = `${ppl.length} (${ppl.filter((c) => c.moving).length} moving)`;
    kv.furn.textContent = `${oth.length} (${oth.filter((c) => c.moving).length} moving)`;
    kv.gap.textContent = Number.isFinite(s.monitor.minGap) ? `${s.monitor.minGap.toFixed(2)} m` : s.crowd.people.length ? "-" : "no people";
    if (s.outcome === "running") {
      setTone(running ? "run" : "idle", running ? (s.explorer ? `Exploring: ${Math.round(100 * s.explorer.explored)}% seen` : "Walking to the goal") : s.time > 0 ? "Paused" : "Ready");
      whyEl.textContent = "";
    } else if (s.outcome === "arrived") {
      const gf = s.layout.goalFloor === 0 ? "ground" : s.layout.goalFloor === 1 ? "second" : "third";
      setTone("done", s.layout.floors ? `Reached the goal on the ${gf} floor` : "Reached the goal");
      whyEl.textContent = `In ${s.endedAt!.toFixed(1)} s.`;
    } else if (s.outcome === "fell") {
      setTone("fell", "Fell");
      whyEl.textContent = s.verdict?.detail ?? "";
    } else {
      setTone("fell", "Timed out");
      whyEl.textContent = `Did not reach the goal within ${s.timeLimit.toFixed(0)} s.`;
    }
  }

  async function catchUp() {
    busy = true;
    try {
      while (running && sim && !disposed && owed >= POLICY_DT && sim.outcome === "running") {
        owed -= POLICY_DT;
        await sim.step();
      }
    } catch (e) {
      console.error("room run:", e);
      running = false;
      setTone("fell", "Error");
      whyEl.textContent = "The run stopped because of a software error (see the browser console).";
    } finally {
      busy = false;
    }
    if (sim && sim.outcome !== "running" && running) {
      setRunning(false);
      say(sim.outcome === "arrived" ? "The robot reached the goal." : sim.outcome === "fell" ? "The robot fell." : "The run timed out.");
    }
  }

  function frame(now: number) {
    if (disposed) return;
    raf = requestAnimationFrame(frame);
    const dt = (now - last) / 1000;
    last = now;
    if (replay && sim) {
      if (replay.playing) {
        replay.pos += Math.min(dt, 0.1) * rate * 25;
        const last = replay.run.rec.count - 1;
        if (replay.pos >= last) {
          replay.pos = last;
          replay.playing = false;
          setRunning(false);
          runBtn.textContent = "Play again";
        }
      }
      applyFrame(sim, replay.run.rec, Math.min(replay.run.rec.count - 1, Math.floor(replay.pos)));
    } else if (running && !busy && sim) {
      owed = Math.min(owed + dt * rate, 0.1 * rate);
      void catchUp();
    }
    paint();
    view?.render();
  }

  /** Pose the replay's room at recorded frame k (the robot and the people). Nothing is simulated. */
  function applyFrame(s: RoomSim, rec: Recording, k: number) {
    const { mujoco, model, data } = s.rb.body;
    const o = k * rec.stride;
    for (let i = 0; i < rec.nq; i++) data.qpos[i] = rec.data[o + 1 + i];
    for (let i = 0; i < rec.nPeople; i++) {
      const m = 3 * s.rb.mocap[i];
      data.mocap_pos[m] = rec.data[o + 1 + rec.nq + 2 * i];
      data.mocap_pos[m + 1] = rec.data[o + 2 + rec.nq + 2 * i];
      data.mocap_pos[m + 2] = s.rb.floorHeights[s.crowd.people[i]?.floor ?? 0] + 0.82;
    }
    mujoco.mj_forward(model, data);
  }

  async function startReplay(r: RunResult) {
    if (!loaded || !session || batchBusy || !reportRoom) return;
    const mine = ++building;
    setRunning(false);
    await idle();
    if (disposed || mine !== building) return;
    let next: RoomSim;
    try {
      next = await RoomSim.create({ baseXml: loaded.baseXml, spec: loaded.policySpec, infer: makeInfer(), layout: buildLayout(reportRoom.spec, r.seed), nPeople: r.nPeople, seed: r.seed, policy: r.policy });
    } catch (e) {
      console.error("room replay:", e);
      return;
    }
    if (disposed || mine !== building) {
      next.dispose();
      return;
    }
    const old = sim;
    sim = next;
    view?.setSim(next);
    old?.dispose();
    replay = { run: r, pos: 0, playing: true };
    setReplayUi(true);
    setRunning(true);
    renderReplayInfo();
    paint();
    say(`Replaying ${describeRun(r)}.`);
  }

  function setBatchUi(on: boolean) {
    for (const el of [buildBtn, exampleBtn, nextBtn, seedInput, batchBtn, polNaive, polCareful, resetBtn, runBtn]) (el as HTMLButtonElement).disabled = on;
    batchCancel.hidden = !on;
  }

  async function startBatch() {
    if (!loaded || !session || batchBusy || !sim) return;
    setRunning(false);
    await idle();
    if (disposed) return;
    batchBusy = true;
    batchStop = false;
    setBatchUi(true);
    const room = spec;
    const sentence = builtSentence;
    batchNote.classList.remove("err");
    batchNote.textContent = room.people === 0 ? "This room has no people, so NAIVE and CAREFUL will behave the same. Running anyway..." : "Starting...";
    let out: RunResult[] = [];
    let failed = false;
    try {
      out = await runBatch({
        baseXml: loaded.baseXml,
        policySpec: loaded.policySpec,
        infer: makeInfer(),
        room,
        onProgress: (d, t, r) => {
          if (!disposed) batchNote.textContent = `Run ${d} of ${t} done (${r.policy.toUpperCase()}, seed ${r.seed}: ${r.outcome === "arrived" ? "reached the goal" : r.outcome === "fell" ? "fell" : "timed out"}).`;
        },
        shouldStop: () => batchStop || disposed,
      });
    } catch (e) {
      console.error("room batch:", e);
      failed = true;
    } finally {
      batchBusy = false;
    }
    if (disposed) return;
    setBatchUi(false);
    setRunning(false);
    if (failed) {
      batchNote.classList.add("err");
      batchNote.textContent = "The test stopped because of a software error (see the browser console). No report.";
    } else if (batchStop || out.length < SEED_RUNS) {
      batchNote.textContent = `Cancelled after ${out.length} of ${SEED_RUNS} runs. No report.`;
    } else {
      results = out;
      reportRoom = { spec: room, sentence };
      batchNote.textContent = "Done. The report is below the view.";
      renderReport();
      say("The safety test is finished. The report is below the view.");
    }
  }

  function renderReport() {
    report.textContent = "";
    report.hidden = results.length === 0 || !reportRoom;
    if (report.hidden || !reportRoom) return;
    const S = POLICIES.map((p) => summarize(results, p));
    const worst = worstRun(results);

    const copyBtn = h("button", { type: "button", class: "btn sm" }, "Copy report");
    copyBtn.onclick = async () => {
      const text = reportText(results, reportRoom!.spec, reportRoom!.sentence);
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = "Copied";
      } catch {
        // No clipboard access (an http page, or the browser said no): show the text so it can be selected and copied by hand.
        copyBtn.textContent = "Select and copy the text below";
        if (!report.querySelector(".room-copybox")) {
          const box = h("textarea", { class: "room-copybox", readonly: "", rows: "12", "aria-label": "Report text" });
          box.value = text;
          report.querySelector(".room-row")?.after(box);
          box.focus();
          box.select();
        }
      }
    };
    const actions = h("div", { class: "room-row" });
    if (worst) {
      const wb = h("button", { type: "button", class: "btn sm solid" }, "Replay the worst run");
      wb.onclick = () => void startReplay(worst);
      actions.append(wb);
    }
    actions.append(copyBtn);
    report.append(h("div", { class: "room-report-head" }, h("b", {}, "Safety test report"), h("span", { class: "note" }, `${reportRoom.sentence}. 20 seeded variations, both pilots on the same seeds.`)), actions);
    if (worst) report.append(h("p", { class: "note" }, `Worst run: ${describeRun(worst)}. Ranked by: falls, then timeouts, then most collisions, then most near-misses, then closest person.`));

    for (const n of coverageNotes(results, reportRoom.spec)) report.append(h("p", { class: "note warn" }, n));

    const table = h("table", { class: "room-table" });
    reportRows(S).forEach((cells, i) => {
      const tr = h("tr");
      cells.forEach((c, j) => {
        const cell = h(i === 0 || j === 0 ? "th" : "td", {}, c.startsWith("  ") ? "\u2003" + c.trim() : c);
        if (i === 0 || j === 0) cell.setAttribute("scope", i === 0 ? "col" : "row");
        tr.append(cell);
      });
      table.append(tr);
    });
    report.append(table);

    report.append(h("p", { class: "room-title" }, "In plain words"));
    const words = h("ul", { class: "room-list" });
    for (const l of plainReading(S)) words.append(h("li", {}, l));
    report.append(words);

    const runs = h("details", {}, h("summary", {}, `All ${results.length} runs`));
    const rt = h("table", { class: "room-table" });
    const head = h("tr");
    for (const c of ["Seed", "Pilot", "Result", "Time", "Person touches", "Other touches", "Near-misses", ""]) head.append(h("th", { scope: "col" }, c));
    rt.append(head);
    for (const r of results) {
      const people = r.collisions.filter((c) => c.kind === "person").length;
      const tr = h("tr");
      const result = r.outcome === "arrived" ? "Reached" : r.outcome === "fell" ? "Fell" : "Timed out";
      for (const c of [String(r.seed), r.policy.toUpperCase(), result, `${r.time.toFixed(1)} s`, String(people), String(r.collisions.length - people), String(r.nearMisses.length)]) tr.append(h("td", {}, c));
      const rb = h("button", { type: "button", class: "btn sm" }, "Replay");
      rb.onclick = () => void startReplay(r);
      tr.append(h("td", {}, rb));
      rt.append(tr);
    }
    runs.append(rt);
    report.append(runs);

    const limits = h("details", {}, h("summary", {}, "What these numbers do not tell you"));
    const ul = h("ul", { class: "room-list" });
    for (const l of reportLimits(reportRoom.spec)) ul.append(h("li", {}, l));
    limits.append(ul);
    report.append(limits);
  }

  // ---------------------------------------------------------------- events
  buildBtn.onclick = () => void buildFromText();
  exampleBtn.onclick = () => {
    text.value = EXAMPLE_SENTENCE;
    void buildFromText();
  };
  nextBtn.onclick = () => {
    seed = (seed % 9999) + 1;
    seedInput.value = String(seed);
    void rebuild();
  };
  seedInput.onchange = () => {
    const v = Math.round(Number(seedInput.value));
    seed = Number.isFinite(v) && v >= 1 ? Math.min(9999, v) : 1;
    seedInput.value = String(seed);
    void rebuild();
  };
  const applyWidth = (idx: 0 | 1, input: HTMLInputElement) => {
    const fl = spec.floors[idx];
    if (!fl) return;
    const raw = input.value.trim();
    if (!raw) fl.width_m = null;
    else {
      const v = Number(raw);
      fl.width_m = Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null;
    }
    void rebuild();
  };
  f2WidthIn.onchange = () => applyWidth(0, f2WidthIn);
  f3WidthIn.onchange = () => applyWidth(1, f3WidthIn);
  pathChk.onchange = () => view?.setPathVisible(pathChk.checked);
  scanChk.onchange = () => view?.setScanVisible(scanChk.checked);
  for (const r of [polNaive, polCareful])
    r.onchange = async () => {
      livePolicy = polCareful.checked ? "careful" : "naive";
      if (!sim || replay || batchBusy) return;
      setRunning(false);
      await idle();
      sim.policy = livePolicy;
      sim.reset();
      owed = 0;
      renderInfo();
      paint();
    };
  batchBtn.onclick = () => void startBatch();
  batchCancel.onclick = () => {
    batchStop = true;
    batchNote.textContent = "Cancelling...";
  };
  scrub.oninput = () => {
    if (!replay) return;
    replay.pos = Number(scrub.value);
    replay.playing = false;
    setRunning(false);
  };
  exitReplayBtn.onclick = () => {
    replay = null;
    setReplayUi(false);
    void rebuild();
  };
  runBtn.onclick = async () => {
    if (!sim) return;
    if (replay) {
      if (replay.playing) {
        replay.playing = false;
        setRunning(false);
      } else {
        if (replay.pos >= replay.run.rec.count - 1) replay.pos = 0;
        replay.playing = true;
        setRunning(true);
      }
      return;
    }
    if (running) {
      setRunning(false);
      paint(); // show the paused state at once
      return;
    }
    if (sim.outcome !== "running") {
      await idle();
      sim.reset();
      owed = 0;
    }
    setRunning(true);
  };
  resetBtn.onclick = async () => {
    if (!sim) return;
    if (replay) {
      replay.pos = 0;
      return;
    }
    setRunning(false);
    await idle();
    sim.reset();
    owed = 0;
    paint();
  };
  for (const b of rateBtns)
    b.onclick = () => {
      rate = Number(b.dataset.r);
      for (const o of rateBtns) o.setAttribute("aria-pressed", String(o === b));
    };
  for (const b of viewBtns)
    b.onclick = () => {
      view?.setView(b.dataset.v as RoomViewName);
      for (const o of viewBtns) o.setAttribute("aria-pressed", String(o === b));
    };
  const onKey = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = document.activeElement?.tagName ?? "";
    if (tag === "TEXTAREA" || tag === "SELECT" || tag === "INPUT" || tag === "BUTTON") return;
    if (e.key === " ") {
      e.preventDefault();
      runBtn.click();
    } else if (e.key.toLowerCase() === "r") resetBtn.click();
  };
  window.addEventListener("keydown", onKey);

  // ---------------------------------------------------------------- start (the tab is already on screen)
  try {
    view = new RoomView(stageEl);
  } catch (e) {
    console.error("room view:", e);
    setTone("fell", "No 3D view");
    whyEl.textContent = "This browser could not start WebGL.";
  }
  raf = requestAnimationFrame(frame);
  renderReader();

  void (async () => {
    try {
      const [baseXml, policySpec, manifest] = await Promise.all([
        fetch(base + "models/riglab.xml").then((r) => r.text()),
        fetch(base + "models/policy_spec.json").then((r) => r.json() as Promise<PolicySpec>),
        fetch(base + "models/policies.json").then((r) => r.json() as Promise<{ default: string; versions: { id: string; file: string }[] }>),
      ]);
      const v = manifest.versions.find((x) => x.id === manifest.default) ?? manifest.versions[0];
      const modelRes = await fetch(base + "models/policies/" + v.file);
      const modelBytes = new Uint8Array(await modelRes.arrayBuffer());
      const sess = await ResilientPolicySession.create(
        modelBytes,
        { baseUrl: new URL(base, location.href).href, obsSize: policySpec.observation.total, actionSize: policySpec.action.size },
        (res) => onEp?.({ backend: res.backend }),
      );
      if (disposed) {
        void sess.release();
        return;
      }
      onEp?.({ backend: sess.backend });
      session = sess;
      loaded = { baseXml, policySpec };
      await rebuild();
    } catch (e) {
      console.error("room load:", e);
      if (!disposed) {
        setTone("fell", "Could not load");
        whyEl.textContent = "The robot or the policy did not load. Reload the page and try again.";
      }
    }
  })();

  // ---------------------------------------------------------------- cleanup
  return {
    async dispose() {
      if (disposed) return;
      disposed = true;
      running = false;
      batchStop = true;
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKey);
      // Take the tab off the page first, so it disappears at once ...
      setupRail.classList.remove("room-on");
      appGrid.classList.remove("room-on");
      stageMain.classList.remove("room-on");
      root.remove();
      mount.textContent = "";
      mount.classList.remove("room-pane");
      view?.dispose();
      view = null;
      // ... then free the physics once any decision still in flight has finished.
      await idle();
      sim?.dispose();
      sim = null;
      await session?.release();
      session = null;
      loaded = null;
    },
  };
}
