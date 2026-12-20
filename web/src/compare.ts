// Compare page: two robots, same ground, same speed, same shoves. Each runs its own policy in its own MuJoCo world.
//
// Fairness rule: both robots take the same 20 ms decision at the same simulated time, so a shove,
// a speed change or a ground change always reaches both of them together.
import * as ort from "onnxruntime-web/wasm";
import { stageTheme } from "./physicsBody.ts";
import type { PolicySpec } from "./policyRunner.ts";
import { parseShare } from "./shareLink.ts";
import { PRESETS, challengeFromQuery, cleanChallenge, type Challenge } from "./challenge.ts";
import { finishBoot, loadBinary } from "./boot.ts";
import { describeChallenge, downloadText } from "./crashLog.ts";
import { warmAi } from "./askAi.ts";
import { Telemetry } from "./compareCharts.ts";
import { feedPendingModel } from "./cloudModel.ts";
import { skyTexture } from "./compareStage.ts";
import { $, Lane, SLOT, cap1, computeOutcome, resOf } from "./compareLane.ts";
import { initCompareBench } from "./compareBench.ts";
import { initCompareControls } from "./compareControls.ts";

const base = import.meta.env.BASE_URL;
ort.env.wasm.wasmPaths = { wasm: base + "ort/ort-wasm-simd-threaded.wasm" };
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmBinary = await loadBinary(
  "ort",
  base + "ort/ort-wasm-simd-threaded.wasm",
);

const DT = 0.02,
  SHOVE_STEPS = 5, // a shove lasts 5 decisions = 0.1 s
  COOLDOWN_S = 1,
  SAMPLE_EVERY = 5, // one chart point per 0.1 s
  SUITE_RATE = 8; // the benchmark runs this much faster than real time
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

type Version = { id: string; label: string; file: string; card?: string };
const baseXml = await (await fetch(base + "models/riglab.xml")).text();
const spec = (await (
  await fetch(base + "models/policy_spec.json")
).json()) as PolicySpec;
const manifest = (await (
  await fetch(base + "models/policies.json")
).json()) as { default: string; versions: Version[] };
stageTheme.floor = 0xd5dbe1;
stageTheme.gridMajor = 0xb4bdc6;
stageTheme.gridMinor = 0xc9d0d7;
const sky = skyTexture();

// ------------------------------------------------------------------ shared simulation state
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
  busy = false,
  owed = 0,
  simTime = 0,
  steps = 0,
  nextShove = 0,
  nextAuto = 0,
  linked = true,
  leader = 0,
  maxSim: number | null = null;

const laneCtx = {
  baseXml,
  spec,
  sky,
  reduceMotion,
  isRunning: () => running,
  getSimTime: () => simTime,
  getShoveN: () => shoveN,
  getShowScan: () => showScan,
  getPushBanner: () => ({ text: pushBannerText, until: pushBannerUntil }),
  onLeaderChange: (idx: number) => {
    leader = idx;
  },
};
const lanes = [
  new Lane($("viewA"), "a", 0, laneCtx),
  new Lane($("viewB"), "b", 1, laneCtx),
];
const tele = new Telemetry($("cvDist"), $("cvUp"));
const idle = async () => {
  while (busy) await new Promise((r) => setTimeout(r, 5));
};

// ------------------------------------------------------------------ control locking
let locks = 0;
let suiteActive = false;
const lockables = () =>
  document.querySelectorAll<
    | HTMLButtonElement
    | HTMLInputElement
    | HTMLSelectElement
    | HTMLTextAreaElement
  >(
    ".rail button, .rail select, .rail input, .rail textarea, .dock button, .lh select, .lh input, .swap, .tele button",
  );
function applyLock() {
  const off = locks > 0 || suiteActive;
  lockables().forEach(
    (e) => (e.disabled = off && !e.hasAttribute("data-keep")),
  );
}
const lock = (on: boolean) => {
  locks += on ? 1 : -1;
  applyLock();
};

const runLabel = () =>
  lanes.every((l) => l.done)
    ? "Run again"
    : simTime > 0
      ? "Resume"
      : "Run both";
function setRunning(on: boolean) {
  running = on;
  const b = $("run");
  b.textContent = on ? "Pause" : runLabel();
  b.dataset.on = String(on);
}

// ------------------------------------------------------------------ models
const uploaded: (ort.InferenceSession | undefined)[] = [undefined, undefined];
const uploadName = ["", ""];
const versions = new Map<string, Version>(
  manifest.versions.map((v) => [v.id, v]),
);
const sel = [$<HTMLSelectElement>("selA"), $<HTMLSelectElement>("selB")];
for (const s of sel)
  manifest.versions.forEach((v) => s.add(new Option(v.label, v.id)));
sel[0].value = manifest.default;
sel[1].value = (
  manifest.versions.find((v) => v.id !== manifest.default) ??
  manifest.versions[0]
).id;
// A shared link can say which two policies to start with (?pa=...&pb=...). Unknown ids are ignored.
const linkedPolicies = parseShare(location.search)?.policies;
linkedPolicies?.forEach((id, i) => {
  if (id && versions.has(id)) sel[i].value = id;
});
const modelLabel = (i: number) =>
  sel[i].value === "upload"
    ? `Your model: ${uploadName[i]}`
    : sel[i].selectedOptions[0].text;
const shortName = (i: number) => modelLabel(i).replace(/\s*\(.*\)\s*$/, "");

async function assignModel(i: number) {
  if (sel[i].value === "upload") {
    lanes[i].session = uploaded[i];
    $(`card${SLOT[i]}`).textContent =
      "Runs on your device only. Nothing is uploaded.";
    return;
  }
  const v = versions.get(sel[i].value)!;
  const bytes = await loadBinary("policy", base + "models/policies/" + v.file);
  lanes[i].session = await ort.InferenceSession.create(bytes, {
    executionProviders: ["wasm"],
  });
  $(`card${SLOT[i]}`).textContent = v.card ?? "";
}

function resetAll() {
  owed = 0;
  simTime = 0;
  steps = 0;
  nextShove = 0;
  nextAuto = autoEvery;
  tele.reset();
  tele.setGoal(lanes[0].goalX);
  lanes.forEach((l, i) => {
    l.reset(speed);
    if (l.body) tele.push(i, 0, l.x, l.runner!.status().upright);
  });
  setRunning(false);
  $("announce").textContent = "";
}

async function rebuild(which = [0, 1]) {
  setRunning(false);
  await idle();
  lock(true);
  try {
    for (const i of which) await assignModel(i);
    await Promise.all(which.map((i) => lanes[i].build(challenge, speed)));
    resetAll();
    paintScenario();
  } finally {
    lock(false);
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
      const s = await ort.InferenceSession.create(
        new Uint8Array(await f.arrayBuffer()),
        { executionProviders: ["wasm"] },
      );
      const n = spec.observation.total;
      const out = await s.run({
        [s.inputNames[0]]: new ort.Tensor("float32", new Float32Array(n), [
          1,
          n,
        ]),
      });
      if (out[s.outputNames[0]].data.length !== 12) throw new Error("output");
      uploaded[i] = s;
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

// ------------------------------------------------------------------ strip & telemetry
const cache = new Map<string, string>();
const put = (id: string, v: string) => {
  if (cache.get(id) !== v) {
    cache.set(id, v);
    $(id).textContent = v;
  }
};
const scenarioLine = () =>
  `${cap1(describeChallenge(challenge))}, grip ${challenge.grip.toFixed(2)}, asked ${speed.toFixed(1)} m/s`;
function paintScenario() {
  const g = lanes[0].goalX;
  $("flag").hidden = g === null;
  put("endLbl", g === null ? "Open ground" : `Finish, ${g.toFixed(1)} m`);
}
function paintStrip() {
  const o = computeOutcome(lanes, simTime, running, shortName);
  put("headline", o.head);
  put("subline", o.sub);
  $("headline").dataset.tone =
    o.tone === "live" || o.tone === "level" ? "idle" : o.tone;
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
  downloadText(
    `riglab-compare-${Date.now().toString(36)}.json`,
    JSON.stringify(report, null, 1),
  );
};

// ------------------------------------------------------------------ simulation step
const shove = () => {
  if (!lanes.some((l) => !l.done)) return;
  if (!running) {
    pushBannerText = "Start run first";
    pushBannerUntil = performance.now() + 850;
    return;
  }
  if (simTime < nextShove) {
    pushBannerText = `Cooldown ${(nextShove - simTime).toFixed(1)} s`;
    pushBannerUntil = performance.now() + 650;
    return;
  }
  lanes.forEach((l) => {
    if (l.done) return;
    l.shoveLeft = SHOVE_STEPS;
    l.lastShove = simTime;
  });
  nextShove = simTime + COOLDOWN_S;
  pushBannerText = "Shoved";
  pushBannerUntil = performance.now() + 550;
};

function setRate(r: number) {
  rate = r;
  document
    .querySelectorAll("#rateGrp button")
    .forEach((x) =>
      x.setAttribute(
        "aria-pressed",
        String(Number((x as HTMLElement).dataset.r) === r),
      ),
    );
}

function setLinked(on: boolean) {
  linked = on;
  $("link").setAttribute("aria-pressed", String(on));
}

async function catchUp() {
  busy = true;
  try {
    while (running && owed >= DT) {
      owed -= DT;
      simTime += DT;
      steps++;
      if (autoEvery > 0 && simTime >= nextAuto) {
        shove();
        nextAuto += autoEvery;
      }
      const status = await Promise.all(lanes.map((l) => l.decide(speed)));
      status.forEach((s, i) => {
        if (!s) return;
        const l = lanes[i];
        if (steps % SAMPLE_EVERY === 0 || l.done)
          tele.push(i, l.runner!.time, l.x, s.upright);
        if (l.done) tele.end(i, l.runner!.time, l.verdict ? "fell" : "done");
      });
      if (lanes.every((l) => l.done) || (maxSim !== null && simTime >= maxSim))
        setRunning(false);
    }
    lanes.forEach((l) => l.body?.redraw());
  } catch (err) {
    setRunning(false);
    put("headline", "Something stopped the run");
    put("subline", String(err));
  } finally {
    busy = false;
  }
}

// ------------------------------------------------------------------ wire controls & benchmark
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
  },
  setChallenge,
  idle,
  applyLock: (active) => {
    suiteActive = active;
    applyLock();
  },
  modelLabel,
});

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
  },
  setAutoEvery: (v) => {
    autoEvery = v;
    nextAuto = v > 0 ? Math.ceil((simTime + 0.01) / v) * v : 0;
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
});
showChallengeFn = controls.showChallenge;

// ------------------------------------------------------------------ start & render loop
let last = performance.now();
function loop(now: number) {
  const k = bench.isActive() ? SUITE_RATE : rate;
  owed =
    running && !busy
      ? Math.min(owed + ((now - last) / 1000) * k, 0.1 * k)
      : owed;
  last = now;
  if (running && !busy) void catchUp();
  const lead = lanes[leader].frame(now, null);
  lanes.forEach((l, i) => i !== leader && l.frame(now, linked ? lead : null));
  paintStrip();
  tele.draw();
  if (!running && $("run").textContent !== runLabel())
    $("run").textContent = runLabel();
  requestAnimationFrame(loop);
}
warmAi();
const shared = challengeFromQuery(location.search);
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
setLinked(true);
finishBoot();
document.documentElement.dataset.ready = "1";
requestAnimationFrame(loop);
void feedPendingModel($<HTMLInputElement>("fileB"));
