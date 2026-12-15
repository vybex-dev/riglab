// boot.ts: progress for the logo loading screen (.boot) that the heavy pages show while
// MuJoCo, ONNX Runtime and the policy model download.
//
// The binaries are fetched here ourselves so we can count real bytes, then handed to the
// runtimes (physicsBody.ts passes wasmBinary to MuJoCo; each page sets
// ort.env.wasm.wasmBinary). No guessing, no fake progress.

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
let booted = false;

const el = (id: string) => document.getElementById(id);

function say(text: string) {
  const s = el("bootStep");
  if (s) s.textContent = text;
}

function paint() {
  if (booted) return;
  let got = 0;
  let total = 0;
  for (const k of started) {
    got += done[k] ? PARTS[k].total : Math.min(loaded[k], PARTS[k].total);
    total += PARTS[k].total;
  }
  const pct = total ? Math.round((got / total) * 92) : 0; // the last 8% is drawing the stage
  const fill = el("bootFill");
  const num = el("bootPct");
  const bar = el("bootBar");
  if (fill) fill.style.width = pct + "%";
  if (num) num.textContent = pct + "%";
  bar?.setAttribute("aria-valuenow", String(pct));
}

/** Download one runtime/policy binary and count its bytes on the loader's bar. */
export async function loadBinary(part: Part, url: string): Promise<Uint8Array> {
  started.add(part);
  say("Loading " + PARTS[part].label);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const len = Number(res.headers.get("content-length")) || 0;
  if (len > PARTS[part].total) PARTS[part].total = len; // an uncompressed server states the real size
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    loaded[part] = bytes.length;
    done[part] = true;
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
  paint();
  return out;
}

/** Call after the first frame is on screen: fills the bar, then fades the loader out. */
export function finishBoot() {
  if (booted) return;
  booted = true;
  say("Ready");
  const fill = el("bootFill");
  const num = el("bootPct");
  const bar = el("bootBar");
  if (fill) fill.style.width = "100%";
  if (num) num.textContent = "100%";
  bar?.setAttribute("aria-valuenow", "100");
  const box = el("boot");
  if (!box) return;
  box.classList.add("done");
  setTimeout(() => box.remove(), 450);
}
