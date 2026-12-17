// boot.ts: progress for the loading screen (.boot) that the heavy pages show while
// MuJoCo, ONNX Runtime and the policy model download.
//
// The loader is a tiny robot walking the terrains the policy was trained on (flat, stairs,
// slope, rough, mountain). How far it has walked is the real share of bytes downloaded:
// the binaries are fetched here ourselves so we can count them, then handed to the runtimes
// (physicsBody.ts passes wasmBinary to MuJoCo; each page sets ort.env.wasm.wasmBinary).
// No guessing, no fake progress. If the network stalls, the robot stands still.

export type Part = "mujoco" | "ort" | "policy";

// Uncompressed sizes of the pinned binaries (see web/package.json). They only weight the
// bar; a finished part always counts as full, so a small version bump cannot stall it.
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

let booted = false; // finishBoot() was called
let reported = 0; // highest real progress seen, 0..100 (never goes backwards)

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
  const pct = total ? (got / total) * 92 : 0; // the last 8% is drawing the stage
  if (pct > reported) reported = pct;
}

/** Download one runtime/policy binary and count its bytes toward the walk. */
export async function loadBinary(part: Part, url: string): Promise<Uint8Array> {
  started.add(part);
  say("Loading " + PARTS[part].label);
  partState(part, "on");
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const len = Number(res.headers.get("content-length")) || 0;
  if (len > PARTS[part].total) PARTS[part].total = len; // an uncompressed server states the real size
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

/** Call after the first frame is on screen: the robot finishes the climb, plants the flag,
 *  then the loader wipes away. */
export function finishBoot() {
  if (booted) return;
  booted = true;
  reported = 100;
  finishedAt = performance.now();
  say("Ready");
  if (!box) return;
  // No animation loop (reduced motion before first frame, etc.): leave right away.
  if (!raf) leave();
}

// ---------------------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------------------

const box = el("boot");
const ground = el("bootGround") as SVGPathElement | null;
const trail = el("bootTrail") as SVGPathElement | null;
const bot = el("bootBot");
const reduceMotion = typeof matchMedia !== "undefined" ? matchMedia("(prefers-reduced-motion: reduce)").matches : true;

const X0 = 22; // where the robot starts and ends (svg units, see the markup's viewBox)
const X1 = 578;
const THIGH = 10; // leg segment length
const SWING = (24 * Math.PI) / 180; // hip swing at full stride
const CYCLE = 32; // distance covered by one full gait cycle (= two steps, one per stair)

let finishedAt = 0;
let raf = 0;

// Ground height along x, sampled once from the course path in the markup.
const lutX: number[] = [];
const lutY: number[] = [];
let pathLen = 0;
if (ground) {
  pathLen = ground.getTotalLength();
  for (let l = 0; l <= pathLen; l += 1) {
    const p = ground.getPointAtLength(l);
    lutX.push(lutX.length ? Math.max(p.x, lutX[lutX.length - 1]) : p.x);
    lutY.push(p.y);
  }
}
/** Index of the last sample at or left of x. On a stair riser this picks the top of it. */
function at(x: number) {
  let lo = 0;
  let hi = lutX.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lutX[mid] <= x) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
const groundY = (x: number) => lutY[at(x)];

const part = (id: string) => el(id) as unknown as SVGGraphicsElement | null;
const g = {
  bot,
  torso: part("bootTorso"),
  legA: part("bootLegA"),
  kneeA: part("bootKneeA"),
  legB: part("bootLegB"),
  kneeB: part("bootKneeB"),
  armA: part("bootArmA"),
  elbowA: part("bootElbowA"),
  armB: part("bootArmB"),
  elbowB: part("bootElbowB"),
};
const deg = (r: number) => ((r * 180) / Math.PI).toFixed(1);
const secs = typeof document !== "undefined" ? Array.from(document.querySelectorAll<SVGTextElement>("#boot .b-sec")) : [];
const secStart = [16, 136, 216, 316, 416]; // flat, stairs, slope, rough, mountain

// Walker state
let x = X0;
let speed = 0; // smoothed, svg units per second
let phase = 0; // gait phase, advances with distance walked so the feet do not slide
let hipY = NaN;
let lean = 0;
let last = 0;
let lastPct = -1;

/** Hip angle, knee bend and foot position for one leg at gait phase p (g = stride 0..1). */
function leg(p: number, stride: number) {
  const hip = -SWING * stride * Math.sin(p); // negative rotate() = foot forward
  const knee = stride * (0.12 + 0.8 * Math.max(0, Math.cos(p))); // bends while the leg swings through
  return {
    hip,
    knee,
    fx: -THIGH * Math.sin(hip) - THIGH * Math.sin(hip + knee),
    fy: THIGH * Math.cos(hip) + THIGH * Math.cos(hip + knee),
  };
}

function frame(t: number) {
  const dt = Math.min(0.05, last ? (t - last) / 1000 : 0.016);
  last = t;

  // --- where to go: the real progress, and a faster sprint once everything has loaded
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
  if (finishing && t - finishedAt > 1700) x = X1; // never keep the page waiting

  // --- gait
  const stride = reduceMotion ? 0 : Math.min(1, speed / 38);
  phase += (step / CYCLE) * Math.PI * 2;
  const a = leg(phase, stride);
  const b = leg(phase + Math.PI, stride);

  // The hip rides as low as it can while both feet stay on (or above) the ground.
  const hipWant = Math.min(groundY(x + a.fx) - a.fy, groundY(x + b.fx) - b.fy);
  hipY = Number.isNaN(hipY) ? hipWant : hipY + (hipWant - hipY) * (1 - Math.exp(-dt * 24));

  // Lean into hills and into a sprint; breathe a little while standing.
  const slope = (groundY(x + 12) - groundY(x - 12)) / 24; // negative = uphill
  const leanWant =
    0.1 * stride +
    0.75 * Math.atan(Math.max(0, -slope)) +
    0.2 * Math.max(0, Math.min(1, (speed - 70) / 300)) +
    (1 - stride) * 0.012 * Math.sin(t / 420);
  lean += (leanWant - lean) * (1 - Math.exp(-dt * 8));

  g.bot?.setAttribute("transform", `translate(${x.toFixed(2)} ${hipY.toFixed(2)})`);
  g.torso?.setAttribute("transform", `rotate(${deg(lean)})`);
  g.legA?.setAttribute("transform", `rotate(${deg(a.hip)})`);
  g.kneeA?.setAttribute("transform", `translate(0 ${THIGH}) rotate(${deg(a.knee)})`);
  g.legB?.setAttribute("transform", `rotate(${deg(b.hip)})`);
  g.kneeB?.setAttribute("transform", `translate(0 ${THIGH}) rotate(${deg(b.knee)})`);
  // arms swing against the legs on the same side
  const armA = 0.55 * stride * Math.sin(phase);
  const armB = 0.55 * stride * Math.sin(phase + Math.PI);
  const bend = -(0.3 + 0.3 * stride);
  g.armA?.setAttribute("transform", `translate(0 -11) rotate(${deg(armA)})`);
  g.elbowA?.setAttribute("transform", `translate(0 5.5) rotate(${deg(bend)})`);
  g.armB?.setAttribute("transform", `translate(0 -11) rotate(${deg(armB)})`);
  g.elbowB?.setAttribute("transform", `translate(0 5.5) rotate(${deg(bend)})`);

  // --- ink the ground behind the robot, light up the sections it has reached
  if (trail && pathLen) {
    trail.style.strokeDasharray = `${pathLen} ${pathLen}`;
    trail.style.strokeDashoffset = String(pathLen - at(x));
  }
  secs.forEach((s, i) => s.classList.toggle("on", x >= secStart[i] + 8));

  // --- readout follows the robot, so the number and the picture always agree
  const pct = Math.min(100, Math.round(((x - X0) / (X1 - X0)) * 100));
  if (pct !== lastPct) {
    lastPct = pct;
    const num = el("bootPct");
    if (num) num.textContent = pct + "%";
    el("bootBar")?.setAttribute("aria-valuenow", String(pct));
  }

  // --- summit: plant the flag, then wipe the loader away
  if (finishing && x >= X1 - 0.6) {
    box?.classList.add("is-ready");
    setTimeout(leave, reduceMotion ? 0 : 520);
    raf = 0;
    return;
  }
  raf = requestAnimationFrame(frame);
}

let leaving = false;
function leave() {
  if (leaving || !box) return;
  leaving = true;
  box.classList.add("done");
  setTimeout(() => box.remove(), 700);
}

if (box && ground && bot) raf = requestAnimationFrame(frame);
