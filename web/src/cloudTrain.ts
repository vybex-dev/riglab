// Cloud training, part 1: the "Train from these crashes" card on the Auto agent page.
//
//   1. After a run, the card offers to send the falls to the training Worker (worker-train/).
//   2. The Worker starts a private Kaggle GPU run that resumes the v1 policy on a practice set built from them.
//   3. This page asks the Worker for the status every 30 s: queued, running, complete or error.
//   4. When it is complete the .onnx comes back and is handed to the Compare page (cloudModel.ts),
//      which loads it through the same file input as its "Load .onnx" button.
//
// The password goes to the Worker in an X-Pass header. It is kept only in memory, or in sessionStorage
// when the box is ticked. The Kaggle keys never reach the browser: only the Worker has them.
// If the Worker is missing or unreachable the card shows a plain message and nothing else on the page changes.
import type { CrashRecord } from "./crashLog.ts";
import { stashModel } from "./cloudModel.ts";

/** Where the training Worker lives. Override with VITE_TRAIN_URL when you build. */
export const TRAIN_URL: string = import.meta.env.VITE_TRAIN_URL || "https://riglab-train.vybex.workers.dev";

const JOB_KEY = "riglab.cloud.job.v1"; // localStorage: which Kaggle run this browser started (no secret in it)
const PASS_KEY = "riglab.cloud.pass.v1"; // sessionStorage, only when "Remember" is ticked
const JOB_MAX_AGE_MS = 12 * 3600 * 1000;
const POLL_FIRST_MS = 10_000;
const POLL_MS = 30_000;
const MAX_POLL_FAILS = 10; // about 5 minutes without an answer
const MAX_MODEL_WAITS = 6;
const MAX_PAYLOAD_CHARS = 1_400_000; // the Worker refuses more
const MIN_MODEL_BYTES = 10_000;
const ITERATION_CHOICES = [50, 100, 200, 300, 500, 1000, 1500];

type Phase = "idle" | "locked" | "starting" | "queued" | "running" | "downloading" | "done" | "error";
type Job = { job: string; version: number | null; iterations: number; started: number };
type Source = { report: () => { crashes: readonly CrashRecord[] } };
export type CloudTrain = { runStarted: () => void; runFinished: (falls: number) => void };

class TrainError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

const PILL: Record<Phase, [string, string]> = {
  idle: ["Idle", ""],
  locked: ["Locked", "lose"],
  starting: ["Starting", "live"],
  queued: ["Queued", "live"],
  running: ["Running", "live"],
  downloading: ["Downloading", "live"],
  done: ["Done", "win"],
  error: ["Error", "lose"],
};

const clock = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
};
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function readJob(): Job | null {
  try {
    const j = JSON.parse(localStorage.getItem(JOB_KEY) || "null") as Partial<Job> | null;
    if (j && typeof j.job === "string" && typeof j.started === "number" && typeof j.iterations === "number" && Date.now() - j.started < JOB_MAX_AGE_MS) {
      return { job: j.job, version: typeof j.version === "number" ? j.version : null, iterations: j.iterations, started: j.started };
    }
  } catch {
    /* storage blocked or damaged */
  }
  return null;
}
function writeJob(job: Job | null) {
  try {
    if (job) localStorage.setItem(JOB_KEY, JSON.stringify(job));
    else localStorage.removeItem(JOB_KEY);
  } catch {
    /* the run still works, it just cannot be picked up after a reload */
  }
}

/** One call to the Worker. Throws TrainError with a message a person can read. */
async function call(path: string, pass: string, body?: unknown): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(TRAIN_URL.replace(/\/+$/, "") + path, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? { "X-Pass": pass } : { "X-Pass": pass, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(path.startsWith("/model") ? 120_000 : 30_000),
    });
  } catch {
    throw new TrainError("Could not reach the training service (offline, blocked, or the Worker URL is wrong).");
  }
  if (res.ok) return res;
  const data = (await res.json().catch(() => null)) as { error?: unknown } | null;
  const message = typeof data?.error === "string" ? data.error : "";
  if (res.status === 401) throw new TrainError(message || "Wrong password.", 401);
  if (res.status === 429) throw new TrainError("Too many requests. Wait a minute and try again.", 429);
  if (res.status === 403) throw new TrainError("This site is not allowed to use the training service.", 403);
  if (res.status === 404 && !message) throw new TrainError("The training service was not found at that address.", 404);
  throw new TrainError(message || `The training service returned an error (HTTP ${res.status}).`, res.status);
}

export function mountCloudTrain(src: Source): CloudTrain {
  const card = document.getElementById("cloudTrain");
  if (!card) return { runStarted() {}, runFinished() {} }; // page without the card: nothing to do
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const pill = $("ctPill");
  const iterSel = $<HTMLSelectElement>("ctIter");
  const passInput = $<HTMLInputElement>("ctPass");
  const remember = $<HTMLInputElement>("ctRemember");
  const startBtn = $<HTMLButtonElement>("ctStart");
  const checkBtn = $<HTMLButtonElement>("ctCheck");
  const statusEl = $("ctStatus");
  const doneRow = $("ctDone");
  const openLink = $<HTMLAnchorElement>("ctOpen");
  const downloadBtn = $<HTMLButtonElement>("ctDownload");
  const noteEl = $("ctNote");

  let phase: Phase = "idle";
  let message = "";
  let falls = 0;
  let agentBusy = false;
  let job: Job | null = readJob();
  let pollTimer = 0;
  let tickTimer = 0;
  let pollFails = 0;
  let modelWaits = 0;
  let modelBytes: Uint8Array | null = null;
  let modelName = "";
  let savedForCompare = false;
  let finishedIn = "";

  for (const n of ITERATION_CHOICES) iterSel.add(new Option(String(n), String(n)));
  iterSel.value = "100";
  try {
    const kept = sessionStorage.getItem(PASS_KEY);
    if (kept) {
      passInput.value = kept;
      remember.checked = true;
    }
  } catch {
    /* no sessionStorage: the password stays in the field only */
  }

  const busy = () => phase === "starting" || phase === "queued" || phase === "running" || phase === "downloading";
  const elapsed = () => (job ? clock(Date.now() - job.started) : "");

  function estimate(): string {
    const n = Number(iterSel.value);
    const lo = Math.round(6 + (n * 1.5) / 60);
    const hi = Math.round(12 + (n * 3) / 60);
    return `Estimate: ${lo} to ${hi} min in total (setup about 5 to 10 min, then 1.5 to 3 s per iteration; not measured on riglab yet).`;
  }

  function render() {
    const [label, tone] = PILL[phase];
    pill.textContent = label;
    pill.dataset.tone = tone;
    let text = message;
    let toneName = "";
    if (phase === "idle") {
      text = agentBusy ? "Wait for the agent run to finish." : falls > 0 ? `${plural(falls, "fall", "falls")} from this run will be sent.` : message || "This run had no falls, so there is nothing to train from.";
    } else if (phase === "locked") {
      toneName = "bad";
    } else if (phase === "starting") {
      text = `Sending ${plural(falls, "fall", "falls")} to the training service ...`;
    } else if (phase === "queued") {
      text = `Queued on Kaggle, waiting for a GPU. ${elapsed()} elapsed.`;
    } else if (phase === "running") {
      text = `Running on Kaggle. ${elapsed()} elapsed.`;
    } else if (phase === "downloading") {
      text = "Training finished. Downloading the model ...";
    } else if (phase === "done") {
      text = savedForCompare
        ? `Finished in ${finishedIn}. Saved for Compare: it loads there as robot B, next to the bundled policy as robot A.`
        : `Finished in ${finishedIn}. It could not be saved for Compare in this browser: download it, then use Load .onnx on the Compare page.`;
      toneName = savedForCompare ? "ok" : "";
    } else if (phase === "error") {
      toneName = "bad";
    }
    if (busy() && phase !== "starting" && pollFails > 0) text += ` No answer from the service (${pollFails}), trying again.`;
    statusEl.textContent = text;
    statusEl.dataset.tone = toneName || (tone === "live" ? "live" : "");
    const locked = busy();
    iterSel.disabled = locked;
    passInput.disabled = locked;
    remember.disabled = locked;
    startBtn.disabled = locked || agentBusy || falls === 0;
    startBtn.textContent = phase === "done" || phase === "error" ? "Train again" : "Start training";
    checkBtn.hidden = !(job && !busy() && phase !== "done");
    doneRow.hidden = phase !== "done";
    noteEl.textContent = phase === "idle" || phase === "locked" || phase === "error" ? estimate() : phase === "done" ? "" : "You can leave this page open in the background. The run keeps going on Kaggle either way.";
  }

  function setPhase(next: Phase, text = "") {
    phase = next;
    message = text;
    window.clearInterval(tickTimer);
    if (next === "queued" || next === "running") tickTimer = window.setInterval(render, 1000);
    render();
  }

  function rememberPassword(pass: string) {
    try {
      if (remember.checked) sessionStorage.setItem(PASS_KEY, pass);
      else sessionStorage.removeItem(PASS_KEY);
    } catch {
      /* ignore */
    }
  }
  function forgetPassword() {
    try {
      sessionStorage.removeItem(PASS_KEY);
    } catch {
      /* ignore */
    }
  }

  function fail(e: unknown) {
    window.clearTimeout(pollTimer);
    if (e instanceof TrainError && e.status === 401) {
      forgetPassword();
      remember.checked = false;
      setPhase("locked", "Wrong password. Try again.");
      passInput.select();
      return;
    }
    setPhase("error", e instanceof Error ? e.message : String(e));
  }

  function schedule(ms: number) {
    window.clearTimeout(pollTimer);
    pollTimer = window.setTimeout(() => void poll(), ms);
  }

  const query = () => `?job=${encodeURIComponent(job!.job)}${job!.version ? `&version=${job!.version}` : ""}`;

  async function poll() {
    if (!job) return;
    const pass = passInput.value;
    try {
      const res = await call("/status" + query(), pass);
      const data = (await res.json()) as { state?: string; message?: string };
      pollFails = 0;
      rememberPassword(pass);
      if (data.state === "complete") return void (await fetchModel(pass));
      if (data.state === "error") {
        writeJob(null);
        return setPhase("error", `Training failed on Kaggle. ${data.message ?? ""}`.trim());
      }
      if (data.state === "idle") {
        writeJob(null);
        return setPhase("error", "Kaggle has no record of this run. Start it again.");
      }
      setPhase(data.state === "queued" ? "queued" : "running");
      schedule(POLL_MS);
    } catch (e) {
      if (e instanceof TrainError && e.status === 401) return fail(e);
      if (++pollFails >= MAX_POLL_FAILS) {
        pollFails = 0;
        return setPhase("error", `Lost contact with the training service. The run may still be going: press Check job to look again. (${e instanceof Error ? e.message : ""})`);
      }
      render();
      schedule(POLL_MS);
    }
  }

  async function fetchModel(pass: string) {
    if (!job) return;
    setPhase("downloading");
    try {
      const res = await call("/model" + query(), pass);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length < MIN_MODEL_BYTES) throw new TrainError("The downloaded model is too small to be a policy. Press Train again.");
      modelBytes = bytes;
      modelName = `riglab_cloud_${job.iterations}it.onnx`;
      savedForCompare = await stashModel(bytes, modelName);
      finishedIn = clock(Date.now() - job.started);
      modelWaits = 0;
      writeJob(null);
      job = null;
      setPhase("done");
    } catch (e) {
      // 409: the Worker says the run is not finished or the output belongs to another run; keep waiting a little.
      if (e instanceof TrainError && e.status === 409 && ++modelWaits < MAX_MODEL_WAITS) {
        setPhase("running");
        return schedule(POLL_MS);
      }
      modelWaits = 0;
      fail(e);
    }
  }

  async function start() {
    const pass = passInput.value;
    if (!pass) {
      setPhase("locked", "Enter the password first.");
      passInput.focus();
      return;
    }
    const crashes = src.report().crashes;
    if (!crashes.length) return setPhase("idle", "This run had no falls, so there is nothing to train from.");
    // The practice-set builder reads only the fall records, so the per-fall frame traces stay behind (they are most of the file).
    const agent = { schema: 1, app: "riglab-agent", exported: new Date().toISOString(), crashes: crashes.map((c) => ({ ...c, last2s: [] })) };
    const body = { agent, iterations: Number(iterSel.value) };
    if (JSON.stringify(body).length > MAX_PAYLOAD_CHARS) {
      return setPhase("error", `${plural(crashes.length, "fall is", "falls are")} too many to send in one go. Run the Quick level, or switch some ground types off, and export again.`);
    }
    falls = crashes.length;
    pollFails = 0;
    modelWaits = 0;
    setPhase("starting");
    try {
      const res = await call("/train", pass, body);
      const data = (await res.json()) as { job?: string; version?: number | null; iterations?: number };
      if (typeof data.job !== "string") throw new TrainError("The training service gave an answer this page does not understand.");
      rememberPassword(pass);
      job = { job: data.job, version: typeof data.version === "number" ? data.version : null, iterations: Number(data.iterations) || body.iterations, started: Date.now() };
      writeJob(job);
      setPhase("queued");
      schedule(POLL_FIRST_MS);
    } catch (e) {
      fail(e);
    }
  }

  startBtn.onclick = () => void start();
  checkBtn.onclick = () => {
    if (!passInput.value) {
      setPhase("locked", "Enter the password first.");
      passInput.focus();
      return;
    }
    pollFails = 0;
    setPhase(job ? "queued" : "idle");
    void poll();
  };
  passInput.onkeydown = (e) => {
    if (e.key === "Enter" && !startBtn.disabled) void start();
  };
  passInput.oninput = () => {
    if (phase === "locked") setPhase("idle");
  };
  iterSel.onchange = render;
  remember.onchange = () => {
    if (!remember.checked) forgetPassword();
  };

  downloadBtn.onclick = () => {
    if (!modelBytes) return;
    const url = URL.createObjectURL(new Blob([modelBytes.slice()], { type: "application/octet-stream" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = modelName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  openLink.onclick = async (e) => {
    e.preventDefault();
    // Save it again first: Compare takes the model once, so an earlier visit may have used it up.
    if (modelBytes && !(await stashModel(modelBytes, modelName))) {
      savedForCompare = false;
      render();
      return;
    }
    location.assign(openLink.href);
  };

  // A run started before a reload is still going on Kaggle: say so, and look again if the password is at hand.
  if (job) {
    card.hidden = false;
    message = `A training run started at ${new Date(job.started).toLocaleTimeString()} may still be going.`;
    render();
    if (passInput.value) {
      setPhase("queued");
      void poll();
    }
  } else {
    render();
  }

  return {
    runStarted() {
      agentBusy = true;
      render();
    },
    runFinished(count: number) {
      agentBusy = false;
      falls = count;
      card.hidden = false;
      if (phase === "idle" || phase === "locked") message = "";
      render();
    },
  };
}
