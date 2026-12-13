// Room safety tab (stage 1): type a sentence, get a room with people walking in it, and watch the v1
// humanoid walk to the goal. This file builds the tab's panels, loads the policy, runs the loop, and
// undoes ALL of it in dispose(): the animation loop, the key handler, the WebGL view, the MuJoCo model,
// the policy session and every element it added.
//
// It never reads or writes the crash log (crashLog.ts is not imported): falls in a room are only shown here.
import * as ort from "onnxruntime-web/wasm";
import type { PolicySpec } from "./policyRunner.ts";
import { EXAMPLE_SENTENCE, describeSpec, parseRoomSentence, plural, type FurnitureKind, type RoomSpec } from "./roomSpec.ts";
import { readRoom, type RoomRead } from "./roomAi.ts";
import { buildLayout } from "./roomLayout.ts";
import { POLICY_DT, RoomSim } from "./roomSim.ts";
import { ROOM_VIEWS, RoomView, type RoomViewName } from "./roomView.ts";
import "./room.css";

export type RoomApp = { dispose(): Promise<void> };

const base = import.meta.env.BASE_URL;
const RATES = [1, 2, 4, 8];
const VIEW_LABEL: Record<RoomViewName, string> = { room: "Room", top: "Top", chase: "Chase" };

type El = HTMLElement;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (string | Node)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const k of kids) e.append(k);
  return e;
}

export async function startRoomApp(): Promise<RoomApp> {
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
  let spec: RoomSpec = parseRoomSentence(EXAMPLE_SENTENCE).spec;
  let seed = 1;
  let read: RoomRead | null = null;
  let example = true; // the room shown before the person has typed anything
  let sim: RoomSim | null = null;
  let view: RoomView | null = null;
  let session: ort.InferenceSession | null = null;
  let loaded: { baseXml: string; policySpec: PolicySpec } | null = null;
  let raf = 0;
  let last = performance.now();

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
  const pathChk = h("input", { type: "checkbox", checked: "" });
  const scanChk = h("input", { type: "checkbox", checked: "" });

  mount.append(
    h("section", {}, h("h2", {}, "Describe the room"), text, h("div", { class: "room-row" }, buildBtn, exampleBtn), readerNote, changesList),
    h(
      "section",
      {},
      h("h2", {}, "Layout"),
      h("div", { class: "room-row" }, h("label", { for: "roomSeed" }, "Seed"), seedInput, nextBtn),
      h("p", { class: "note" }, "The same sentence and seed always make the same room, with the people walking the same way."),
      h("div", { class: "room-row" }, h("label", { class: "chk" }, pathChk, "Show free path")),
      h("div", { class: "room-row" }, h("label", { class: "chk" }, scanChk, "Show height scan")),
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
          h("li", {}, "Furniture is solid boxes at real-world size. People are capsules that never react to the robot."),
          h("li", {}, "Falls here are not saved to the crash log."),
        ),
      ),
    ),
  );

  // ---------------------------------------------------------------- centre
  const root = h("div", { class: "room-root" });
  const stageEl = h("div", { class: "view", id: "roomView" });
  const hud = h("div", { class: "hud room-hud", "data-tone": "idle" });
  const stText = h("span", {}, "Loading...");
  const whyEl = h("div", { class: "room-why" });
  const kv: Record<string, HTMLElement> = {};
  const kvBox = h("div", { class: "room-kv" });
  for (const [key, label] of [
    ["time", "Time"],
    ["goal", "To the goal"],
    ["speed", "Speed command"],
    ["turn", "Turn command"],
    ["people", "Touches: people"],
    ["furn", "Touches: furniture/walls"],
    ["gap", "Closest person"],
  ] as const) {
    kv[key] = h("b", {}, "-");
    kvBox.append(h("span", {}, label), kv[key]);
  }
  hud.append(h("div", { class: "st" }, h("span", { class: "dot" }), stText), kvBox, whyEl);

  const runBtn = h("button", { type: "button", class: "go", "data-on": "false" }, "Run");
  const resetBtn = h("button", { type: "button" }, "Reset");
  const rateBtns = RATES.map((r) => h("button", { type: "button", "data-r": String(r), "aria-pressed": String(r === rate) }, `${r}\u00d7`));
  const viewBtns = ROOM_VIEWS.map((v) => h("button", { type: "button", "data-v": v, "aria-pressed": String(v === "room") }, VIEW_LABEL[v]));
  const dock = h("div", { class: "dock", role: "toolbar", "aria-label": "Room run controls" }, runBtn, resetBtn, h("span", { class: "sep" }), ...rateBtns, h("span", { class: "sep" }), ...viewBtns);
  stageEl.append(hud, dock);

  const info = h("div", { class: "room-info" });
  root.append(stageEl, info);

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
    info.append(h("p", {}, `Placed: ${placed || "no furniture"}; ${sim.crowd.people.length} ${sim.crowd.people.length === 1 ? "person" : "people"} walking. Free path ${sim.path.length.toFixed(1)} m. Time limit ${sim.timeLimit.toFixed(0)} s.`));
    for (const n of l.notes) info.append(h("p", { class: "note warn" }, n));
    info.append(h("p", {}, "Stage 1: NAIVE only. The robot follows the free path and ignores people."));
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
    runBtn.textContent = on ? "Pause" : sim && sim.outcome !== "running" ? "Run again" : sim && sim.time > 0 ? "Resume" : "Run";
  }

  async function idle() {
    while (busy) await new Promise((r) => setTimeout(r, 5));
  }

  /** (Re)build the room from `spec` and `seed`. The newest call wins. */
  async function rebuild() {
    if (!loaded || !session || disposed) return;
    const mine = ++building;
    setRunning(false);
    setTone("idle", "Building the room...");
    await idle();
    if (disposed || mine !== building) return;
    const old = sim;
    sim = null;
    old?.dispose();
    const layout = buildLayout(spec, seed);
    const s = session;
    const infer = async (obs: Float32Array) => {
      const r = await s.run({ [s.inputNames[0]]: new ort.Tensor("float32", obs, [1, obs.length]) });
      return r[s.outputNames[0]].data as Float32Array;
    };
    let next: RoomSim;
    try {
      next = await RoomSim.create({ baseXml: loaded.baseXml, spec: loaded.policySpec, infer, layout, nPeople: spec.people, seed });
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
      spec = read.spec;
      renderReader();
      await rebuild();
    } finally {
      buildBtn.disabled = false;
    }
  }

  function paint() {
    if (!sim) return;
    const s = sim;
    kv.time.textContent = `${s.time.toFixed(1)} s`;
    kv.goal.textContent = `${s.distanceToGoal.toFixed(1)} m`;
    kv.speed.textContent = `${s.last.speed.toFixed(2)} m/s`;
    kv.turn.textContent = `${s.last.turn.toFixed(2)} rad/s`;
    const col = s.monitor.collisions;
    const ppl = col.filter((c) => c.kind === "person");
    const oth = col.filter((c) => c.kind !== "person");
    kv.people.textContent = `${ppl.length} (${ppl.filter((c) => c.moving).length} moving)`;
    kv.furn.textContent = `${oth.length} (${oth.filter((c) => c.moving).length} moving)`;
    kv.gap.textContent = Number.isFinite(s.monitor.minGap) ? `${s.monitor.minGap.toFixed(2)} m` : s.crowd.people.length ? "-" : "no people";
    if (s.outcome === "running") {
      setTone(running ? "run" : "idle", running ? "Walking to the goal" : s.time > 0 ? "Paused" : "Ready");
      whyEl.textContent = "";
    } else if (s.outcome === "arrived") {
      setTone("done", "Reached the goal");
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
    if (running && !busy && sim) {
      owed = Math.min(owed + dt * rate, 0.1 * rate);
      void catchUp();
    }
    paint();
    view?.render();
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
  pathChk.onchange = () => view?.setPathVisible(pathChk.checked);
  scanChk.onchange = () => view?.setScanVisible(scanChk.checked);
  runBtn.onclick = async () => {
    if (!sim) return;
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
      ort.env.wasm.wasmPaths = { wasm: base + "ort/ort-wasm-simd-threaded.wasm" };
      ort.env.wasm.numThreads = 1;
      const [baseXml, policySpec, manifest] = await Promise.all([
        fetch(base + "models/riglab.xml").then((r) => r.text()),
        fetch(base + "models/policy_spec.json").then((r) => r.json() as Promise<PolicySpec>),
        fetch(base + "models/policies.json").then((r) => r.json() as Promise<{ default: string; versions: { id: string; file: string }[] }>),
      ]);
      const v = manifest.versions.find((x) => x.id === manifest.default) ?? manifest.versions[0];
      const sess = await ort.InferenceSession.create(base + "models/policies/" + v.file, { executionProviders: ["wasm"] });
      if (disposed) {
        void sess.release();
        return;
      }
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
