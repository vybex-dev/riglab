// boot.ts: progress for the loading screen (.boot) that the tool routes show while
// MuJoCo, ONNX Runtime and the policy model download.
//
// In the single-page shell, routes mount dynamically. Call mountBoot() when a tool route inserts
// #boot into the DOM; binaries already cached in memory stay marked done so mode switches do not
// replay the full download bar.

export type Part = "mujoco" | "ort" | "policy";

const PARTS: Record<Part, { label: string; total: number }> = {
  mujoco: { label: "MuJoCo physics", total: 10_117_577 },
  ort: { label: "ONNX Runtime", total: 14_848_852 },
  policy: { label: "policy model", total: 982_280 },
};

const started = new Set<Part>();
const loaded: Record<Part, number> = { mujoco: 0, ort: 0, policy: 0 };
const done: Record<Part, boolean> = {
  mujoco: false,
  ort: false,
  policy: false,
};

let booted = false;
let leaving = false;
let reported = 0;

const el = (id: string) => (typeof document !== "undefined" ? document.getElementById(id) : null);

function say(text: string) {
  const s = el("bootStep");
  if (s) s.textContent = text;
}

function partState(part: Part, state: "on" | "ok") {
  if (typeof document === "undefined") return;
  const li = document.querySelector(`#boot [data-part="${part}"]`);
  if (!li) return;
  li.classList.remove("on", "ok");
  li.classList.add(state);
}

/** Real progress from the byte counters. Only ever reports a higher number than before. */
function paint() {
  if (booted) return;
  let got = 0;
  let total = 0;
  for (const k of started) {
    got += done[k] ? PARTS[k].total : Math.min(loaded[k], PARTS[k].total);
    total += PARTS[k].total;
  }
  const pct = total ? (got / total) * 92 : 0;
  if (pct > reported) reported = pct;
}

/** Mark an already-cached part as ready on the active boot overlay. */
export function markPartCached(part: Part) {
  started.add(part);
  loaded[part] = PARTS[part].total;
  done[part] = true;
  partState(part, "ok");
  paint();
}

/** Update progress for a part loaded inside a Web Worker. */
export function reportPartProgress(part: Part, loadedBytes: number, totalBytes: number, isDone: boolean) {
  started.add(part);
  if (totalBytes > PARTS[part].total) PARTS[part].total = totalBytes;
  loaded[part] = loadedBytes;
  done[part] = isDone;
  partState(part, isDone ? "ok" : "on");
  if (!isDone) say("Loading " + PARTS[part].label);
  paint();
}

/** Download one runtime/policy binary and count its bytes toward the walk. */
export async function loadBinary(part: Part, url: string): Promise<Uint8Array> {
  started.add(part);
  say("Loading " + PARTS[part].label);
  partState(part, "on");
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const len = Number(res.headers.get("content-length")) || 0;
  if (len > PARTS[part].total) PARTS[part].total = len;
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    loaded[part] = bytes.length;
    done[part] = true;
    partState(part, "ok");
    paint();
    return bytes;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    chunks.push(chunk.value);
    got += chunk.value.length;
    loaded[part] = got;
    paint();
  }
  const out = new Uint8Array(got);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  loaded[part] = got;
  done[part] = true;
  partState(part, "ok");
  paint();
  return out;
}

const reduceMotion =
  typeof matchMedia !== "undefined" ? matchMedia("(prefers-reduced-motion: reduce)").matches : true;

const X0 = 22;
const X1 = 578;
const THIGH = 10;
const SWING = (24 * Math.PI) / 180;
const CYCLE = 32;

let finishedAt = 0;
let raf = 0;

let lutX: number[] = [];
let lutY: number[] = [];
let pathLen = 0;

function ensureLut(ground: SVGPathElement) {
  if (lutX.length > 0) return;
  pathLen = ground.getTotalLength();
  for (let l = 0; l <= pathLen; l += 1) {
    const p = ground.getPointAtLength(l);
    lutX.push(lutX.length ? Math.max(p.x, lutX[lutX.length - 1]) : p.x);
    lutY.push(p.y);
  }
}

function at(xVal: number) {
  let lo = 0;
  let hi = lutX.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lutX[mid] <= xVal) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
const groundY = (xVal: number) => lutY[at(xVal)];

const partEl = (id: string) => el(id) as unknown as SVGGraphicsElement | null;
const deg = (r: number) => ((r * 180) / Math.PI).toFixed(1);
const secStart = [16, 136, 216, 316, 416];

let x = X0;
let speed = 0;
let phase = 0;
let hipY = NaN;
let lean = 0;
let last = 0;
let lastPct = -1;

function leg(p: number, stride: number) {
  const hip = -SWING * stride * Math.sin(p);
  const knee = stride * (0.12 + 0.8 * Math.max(0, Math.cos(p)));
  return {
    hip,
    knee,
    fx: -THIGH * Math.sin(hip) - THIGH * Math.sin(hip + knee),
    fy: THIGH * Math.cos(hip) + THIGH * Math.cos(hip + knee),
  };
}

function leave() {
  const box = el("boot");
  if (leaving || !box) return;
  leaving = true;
  box.classList.add("done");
  setTimeout(() => box.remove(), 700);
}

function frame(t: number) {
  const box = el("boot");
  const bot = el("bootBot");
  if (!box || !bot) {
    raf = 0;
    return;
  }
  const dt = Math.min(0.05, last ? (t - last) / 1000 : 0.016);
  last = t;

  const finishing = booted;
  const target = X0 + ((X1 - X0) * Math.min(100, reported)) / 100;
  const dist = target - x;
  let want = 0;
  if (dist > 0.4) {
    const vmax = finishing ? 560 : 210;
    want = Math.max(24, Math.min(vmax, dist * 3.2));
  }
  speed += (want - speed) * (1 - Math.exp(-dt * 7));
  const step = Math.max(0, reduceMotion ? dist : Math.min(dist, speed * dt));
  x += step;
  if (finishing && t - finishedAt > 1700) x = X1;

  const stride = reduceMotion ? 0 : Math.min(1, speed / 38);
  phase += (step / CYCLE) * Math.PI * 2;
  const a = leg(phase, stride);
  const b = leg(phase + Math.PI, stride);

  const hipWant = Math.min(groundY(x + a.fx) - a.fy, groundY(x + b.fx) - b.fy);
  hipY = Number.isNaN(hipY) ? hipWant : hipY + (hipWant - hipY) * (1 - Math.exp(-dt * 24));

  const slope = (groundY(x + 12) - groundY(x - 12)) / 24;
  const leanWant =
    0.1 * stride +
    0.75 * Math.atan(Math.max(0, -slope)) +
    0.2 * Math.max(0, Math.min(1, (speed - 70) / 300)) +
    (1 - stride) * 0.012 * Math.sin(t / 420);
  lean += (leanWant - lean) * (1 - Math.exp(-dt * 8));

  bot.setAttribute("transform", `translate(${x.toFixed(2)} ${hipY.toFixed(2)})`);
  partEl("bootTorso")?.setAttribute("transform", `rotate(${deg(lean)})`);
  partEl("bootLegA")?.setAttribute("transform", `rotate(${deg(a.hip)})`);
  partEl("bootKneeA")?.setAttribute("transform", `translate(0 ${THIGH}) rotate(${deg(a.knee)})`);
  partEl("bootLegB")?.setAttribute("transform", `rotate(${deg(b.hip)})`);
  partEl("bootKneeB")?.setAttribute("transform", `translate(0 ${THIGH}) rotate(${deg(b.knee)})`);
  const armA = 0.55 * stride * Math.sin(phase);
  const armB = 0.55 * stride * Math.sin(phase + Math.PI);
  const bend = -(0.3 + 0.3 * stride);
  partEl("bootArmA")?.setAttribute("transform", `translate(0 -11) rotate(${deg(armA)})`);
  partEl("bootElbowA")?.setAttribute("transform", `translate(0 5.5) rotate(${deg(bend)})`);
  partEl("bootArmB")?.setAttribute("transform", `translate(0 -11) rotate(${deg(armB)})`);
  partEl("bootElbowB")?.setAttribute("transform", `translate(0 5.5) rotate(${deg(bend)})`);

  const trail = el("bootTrail") as SVGPathElement | null;
  if (trail && pathLen) {
    trail.style.strokeDasharray = `${pathLen} ${pathLen}`;
    trail.style.strokeDashoffset = String(pathLen - at(x));
  }
  const secs = document.querySelectorAll<SVGTextElement>("#boot .b-sec");
  secs.forEach((s, i) => s.classList.toggle("on", x >= secStart[i] + 8));

  const pct = Math.min(100, Math.round(((x - X0) / (X1 - X0)) * 100));
  if (pct !== lastPct) {
    lastPct = pct;
    const num = el("bootPct");
    if (num) num.textContent = pct + "%";
    el("bootBar")?.setAttribute("aria-valuenow", String(pct));
  }

  if (finishing && x >= X1 - 0.6) {
    box.classList.add("is-ready");
    setTimeout(leave, reduceMotion ? 0 : 520);
    raf = 0;
    return;
  }
  raf = requestAnimationFrame(frame);
}

/** Attach/reset the boot animation onto a freshly mounted #boot container. */
export function mountBoot(alreadyWarm = false) {
  if (raf) {
    cancelAnimationFrame(raf);
    raf = 0;
  }
  const box = el("boot");
  if (!box) return;
  if (alreadyWarm) {
    box.remove();
    return;
  }
  booted = false;
  leaving = false;
  reported = 0;
  x = X0;
  speed = 0;
  phase = 0;
  hipY = NaN;
  lean = 0;
  last = 0;
  lastPct = -1;

  for (const part of ["mujoco", "ort", "policy"] as Part[]) {
    if (done[part]) partState(part, "ok");
  }
  paint();

  const ground = el("bootGround") as SVGPathElement | null;
  const bot = el("bootBot");
  if (ground && bot) {
    ensureLut(ground);
    raf = requestAnimationFrame(frame);
  }
}

/** Call after the first frame is on screen: the robot finishes the climb, plants the flag,
 *  then the loader wipes away. */
export function finishBoot() {
  if (booted) return;
  booted = true;
  reported = 100;
  finishedAt = performance.now();
  say("Ready");
  const box = el("boot");
  if (!box) return;
  if (!raf) leave();
}

/** Stop any active boot animation loop on route teardown. */
export function unmountBoot() {
  if (raf) {
    cancelAnimationFrame(raf);
    raf = 0;
  }
}

// Auto-mount if an inline #boot already exists at import time (e.g. legacy HTML pages).
if (typeof document !== "undefined" && el("boot")) mountBoot();
