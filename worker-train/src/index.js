// Cloud training relay: the website asks this Worker to train from the crashes the Auto agent found.
//
// What it does:
//   POST /train    checks the password, slims the agent export, pushes ONE private Kaggle GPU script
//                  kernel ("<user>/riglab-train", a new version each time) and returns {job, version}
//   GET  /status   asks Kaggle how that run is doing: idle | queued | running | complete | error
//   GET  /model    streams policy.onnx from the finished run back to the browser
//   OPTIONS        CORS preflight (the only route that needs no password, browsers cannot add headers to it)
//
// What it guarantees:
//   - the Kaggle credentials live only here (Worker secrets), never in the website, the repo or a log
//   - every route except OPTIONS needs an X-Pass header equal to the TRAIN_PASSWORD secret
//   - browsers on other websites are refused (Origin check); curl has no Origin and is let through,
//     the password is the real lock
//   - it can do ONE job: start the fixed riglab training script. The agent export is only ever data
//     inside that script (base64 of gzip), it is never run as code.
//
// Kaggle API: the same JSON-over-POST routes the official `kaggle` CLI (2.x) uses,
//   https://api.kaggle.com/v1/kernels.KernelsApiService/{SaveKernel | GetKernelSessionStatus | ListKernelSessionOutput}
// Anything not confirmed from the CLI source is listed under "Needs checking" in worker-train/README.md.

const KAGGLE_API = "https://api.kaggle.com/v1/kernels.KernelsApiService";
const KERNEL_SLUG = "riglab-train"; // one kernel, one new version per job
const KERNEL_TITLE = "riglab train"; // must slugify to KERNEL_SLUG
const CKPT_DATASET_SLUG = "riglab-ckpt";
const CKPT_FILE = "model_8250.pt";
const MIN_ITERATIONS = 50;
const MAX_ITERATIONS = 1500;
const DEFAULT_ITERATIONS = 300;
const MAX_BODY_CHARS = 1_500_000; // the free Workers plan allows 10 ms of CPU per request, keep the work small
const MAX_CRASHES = 3000;
const KAGGLE_TIMEOUT_MS = 20_000;
const MODEL_MAX_BYTES = 25_000_000;
const SESSION_TIMEOUT_S = 3 * 3600;

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...headers,
    },
  });

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.kaggleStatus = 0; // set when the error came from a Kaggle answer
  }
}

// ------------------------------------------------------------------ small helpers
function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "https://vybex-dev.github.io")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Constant-time comparison: both sides are hashed first, so length does not leak either. */
async function samePassword(given, expected) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function kaggleUser(env) {
  const user = String(env.KAGGLE_USERNAME || "").trim();
  if (
    !user ||
    !String(env.KAGGLE_KEY || "").trim() ||
    !String(env.TRAIN_PASSWORD || "")
  ) {
    throw new HttpError(
      500,
      "The service is not set up yet (a secret is missing).",
    );
  }
  if (!/^[A-Za-z0-9_.-]{2,60}$/.test(user))
    throw new HttpError(
      500,
      "KAGGLE_USERNAME does not look like a Kaggle username.",
    );
  return user;
}

function kaggleAuthHeader(env) {
  const key = String(env.KAGGLE_KEY).trim();
  // New-style Kaggle API tokens go in a Bearer header, legacy keys (kaggle.json) use HTTP Basic.
  if (key.startsWith("KGAT_")) return `Bearer ${key}`;
  return `Basic ${btoa(`${String(env.KAGGLE_USERNAME).trim()}:${key}`)}`;
}

/** One Kaggle call. Throws HttpError with a message that is safe to show (never the credentials). */
async function kaggle(env, method, body) {
  let res;
  try {
    res = await fetch(`${env.KAGGLE_API_BASE || KAGGLE_API}/${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: kaggleAuthHeader(env),
        "user-agent": "riglab-train-worker",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(KAGGLE_TIMEOUT_MS),
    });
  } catch {
    throw new HttpError(504, "Kaggle did not answer in time.");
  }
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  if (!res.ok || (data && typeof data.code === "number" && data.code >= 400)) {
    const message =
      typeof data?.message === "string"
        ? data.message
        : typeof data?.error === "string"
          ? data.error
          : "";
    const refused = res.status === 401 || res.status === 403;
    // Always 502 towards the browser: a 401 from here must never look like "wrong password".
    const err = new HttpError(
      502,
      refused
        ? "Kaggle refused the Worker's request. Check KAGGLE_USERNAME and KAGGLE_KEY, and that the kernel belongs to that account."
        : message
          ? `Kaggle: ${message.slice(0, 300)}`
          : `Kaggle returned HTTP ${res.status}.`,
    );
    err.kaggleStatus = res.status;
    throw err;
  }
  return data ?? {};
}

// ------------------------------------------------------------------ Kaggle status
const STATUS_NAMES = [
  "queued",
  "running",
  "complete",
  "error",
  "cancel_requested",
  "cancel_acknowledged",
  "new_script",
];
const STATE_OF = {
  queued: "queued",
  new_script: "queued",
  running: "running",
  complete: "complete",
  error: "error",
  cancel_requested: "error",
  cancel_acknowledged: "error",
};

/** Kaggle writes the status as an enum name ("COMPLETE"), older clients as "complete" or "KernelWorkerStatus.COMPLETE". */
export function normaliseStatus(raw) {
  let name = typeof raw === "number" ? STATUS_NAMES[raw] : raw;
  name = String(name ?? "")
    .replace(/^.*\./, "")
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase();
  return STATE_OF[name] ?? null;
}

const versionLabel = (version) =>
  /^[1-9][0-9]{0,6}$/.test(String(version || ""))
    ? { versionLabel: `v${version}` }
    : {};

/** {state, raw, failure}. state is idle when the kernel has never been pushed. */
async function kernelStatus(env, user, version) {
  try {
    const d = await kaggle(env, "GetKernelSessionStatus", {
      userName: user,
      kernelSlug: KERNEL_SLUG,
      ...versionLabel(version),
    });
    // Kaggle's JSON leaves out fields that hold their default value, and "queued" is enum value 0,
    // so a queued run comes back with NO status field at all (seen live: raw was ""). Absent means queued.
    const missing =
      d.status === undefined || d.status === null || d.status === "";
    const state = missing ? "queued" : normaliseStatus(d.status);
    // An answer we do not know is treated as "running": it blocks a second job and keeps the page polling.
    return {
      state: state ?? "running",
      raw: missing ? "(absent: queued)" : String(d.status),
      failure: typeof d.failureMessage === "string" ? d.failureMessage : "",
    };
  } catch (e) {
    // The CLI source says a wrong or missing kernel slug can come back as 403 as well as 404: both mean "never pushed".
    if (
      e instanceof HttpError &&
      (e.kaggleStatus === 404 || e.kaggleStatus === 403)
    )
      return { state: "idle", raw: "", failure: "" };
    throw e;
  }
}

async function listOutput(env, user, version) {
  const d = await kaggle(env, "ListKernelSessionOutput", {
    userName: user,
    kernelSlug: KERNEL_SLUG,
    pageSize: 200,
    ...versionLabel(version),
  });
  return Array.isArray(d.files) ? d.files : [];
}

const findFile = (files, name) =>
  files.find(
    (f) =>
      typeof f?.fileName === "string" &&
      (f.fileName === name || f.fileName.endsWith("/" + name)) &&
      typeof f.url === "string",
  );

async function readSmall(url, limit) {
  try {
    const r = await fetch(url, {
      signal: AbortSignal.timeout(KAGGLE_TIMEOUT_MS),
    });
    if (!r.ok) return "";
    return (await r.text()).slice(0, limit);
  } catch {
    return "";
  }
}

/** Why a run failed: the kernel writes error.txt itself, otherwise Kaggle's failure message. */
async function failureText(env, user, version, failure) {
  let text = "";
  try {
    const file = findFile(await listOutput(env, user, version), "error.txt");
    if (file) text = (await readSmall(file.url, 1500)).trim();
  } catch {
    /* fall through to Kaggle's own message */
  }
  if (!text) text = failure.trim().slice(0, 600);
  if (!text)
    text =
      "The Kaggle run failed. Open the kernel log on kaggle.com for details.";
  return text;
}

// ------------------------------------------------------------------ the agent export
/** Only the fall records matter to tests/build_practice_set.py. Frame traces (last2s) are dropped. */
export function slimAgent(agent) {
  const items = Array.isArray(agent)
    ? agent
    : Array.isArray(agent?.crashes)
      ? agent.crashes
      : null;
  if (!items) throw new HttpError(400, "The agent export has no crashes list.");
  const crashes = items
    .filter(
      (c) =>
        c &&
        typeof c === "object" &&
        !Array.isArray(c) &&
        c.schema === 1 &&
        typeof c.id === "string" &&
        c.challenge &&
        typeof c.challenge === "object",
    )
    .slice(0, MAX_CRASHES)
    .map((c) => ({ ...c, last2s: [] }));
  if (!crashes.length)
    throw new HttpError(400, "The agent export has no falls to train from.");
  return {
    schema: 1,
    app: "riglab-agent",
    exported: new Date().toISOString(),
    crashes,
  };
}

async function gzipBase64(text) {
  const stream = new Blob([text])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// ------------------------------------------------------------------ the script that runs on Kaggle
// Plain text with @@NAME@@ placeholders (no template literal, so nothing in it can be interpolated).
// It holds no secrets. Failures are written to out/error.txt so the page can show them.
const KERNEL_SCRIPT = String.raw`# riglab cloud training kernel. Generated by worker-train, do not edit on Kaggle.
import base64, collections, glob, gzip, json, os, shutil, subprocess, sys, time, traceback
from datetime import datetime, timedelta
from pathlib import Path

JOB = "@@JOB@@"
ITERATIONS = @@ITERATIONS@@
CKPT_NAME = "@@CKPT_FILE@@"
DATASET_SLUG = "@@DATASET_SLUG@@"
REPO_URL = "https://github.com/vybex-dev/riglab.git"
AGENT_GZ_B64 = "@@AGENT@@"

WORK = Path("/kaggle/working")
OUT = WORK / "out"
REPO = WORK / "riglab"
AGENT_JSON = Path("/tmp/agent.json")
RUN_ROOT = REPO / "logs" / "rsl_rl" / "riglab_velocity"
OUT.mkdir(parents=True, exist_ok=True)

# Kaggle session recipe (VERSIONS.md): keep the venv out of /kaggle/working, copy instead of hard-link.
ENV = dict(os.environ, UV_PROJECT_ENVIRONMENT="/tmp/venv", UV_LINK_MODE="copy")
UV = [sys.executable, "-m", "uv"]
timings = {}


class StepError(Exception):
    pass


def say(text):
    print("[riglab-train] " + text, flush=True)


def run(step, cmd, cwd=None, extra_env=None):
    """Run one command, stream its output into the Kaggle log and keep the last lines for error.txt."""
    say(step + ": " + " ".join(cmd))
    t0 = time.time()
    tail = collections.deque(maxlen=40)
    env = dict(ENV, **(extra_env or {}))
    proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace", bufsize=1)
    for line in proc.stdout:
        print(line, end="", flush=True)
        tail.append(line.rstrip())
    code = proc.wait()
    timings[step] = round(time.time() - t0)
    text = "\n".join(tail)
    if code != 0:
        raise StepError(step + " failed (exit code " + str(code) + "). Last lines:\n" + text)
    return text


def checkpoint_number(path):
    return int(path.stem.split("_")[1])


def newest_checkpoint():
    """The same rule mjlab uses to resume: newest run folder by name, then the highest model_<n>.pt."""
    runs = sorted(p for p in RUN_ROOT.iterdir() if p.is_dir()) if RUN_ROOT.exists() else []
    if not runs:
        raise StepError("training wrote no run folder")
    newest = runs[-1]
    ckpts = sorted((p for p in newest.glob("model_*.pt") if p.stem.split("_")[1].isdigit()), key=checkpoint_number)
    if not ckpts:
        raise StepError("training wrote no checkpoint in " + newest.name)
    return newest, ckpts[-1]


def main():
    run("install uv", [sys.executable, "-m", "pip", "install", "-q", "uv"])
    run("clone riglab", ["git", "clone", "-q", "--depth", "1", REPO_URL, str(REPO)])

    AGENT_JSON.write_bytes(gzip.decompress(base64.b64decode(AGENT_GZ_B64)))
    n_crashes = len(json.loads(AGENT_JSON.read_text()).get("crashes", []))
    say("agent export written: " + str(n_crashes) + " crash record(s)")

    run("uv sync", UV + ["sync"], cwd=REPO)
    summary = run("build practice set", UV + ["run", "python", "tests/build_practice_set.py", str(AGENT_JSON)], cwd=REPO)
    (OUT / "practice_summary.txt").write_text(summary)

    seeds = glob.glob("/kaggle/input/**/" + CKPT_NAME, recursive=True)
    if not seeds:
        raise StepError("checkpoint " + CKPT_NAME + " not found under /kaggle/input. Is the dataset '" + DATASET_SLUG + "' attached to this kernel?")
    # A folder name that sorts as the newest run, so --agent.resume True picks it up. It is a minute in
    # the past, so the run that training creates next sorts after it.
    seed_dir = RUN_ROOT / ((datetime.now() - timedelta(minutes=1)).strftime("%Y-%m-%d_%H-%M-%S") + "_seed8250")
    seed_dir.mkdir(parents=True)
    shutil.copy2(seeds[0], seed_dir / CKPT_NAME)
    say("seed checkpoint copied to " + str(seed_dir))

    run(
        "train",
        UV + ["run", "train", "Riglab-Velocity-Rough", "--env.scene.num-envs", "2048", "--agent.logger", "tensorboard",
              "--agent.resume", "True", "--agent.max-iterations", str(ITERATIONS)],
        cwd=REPO,
        extra_env={"RIGLAB_PRACTICE": "training/practice_set.json"},
    )

    run_dir, ckpt = newest_checkpoint()
    if run_dir.name == seed_dir.name:
        raise StepError("training did not create a new run folder; only the seed checkpoint exists")
    say("newest checkpoint: " + str(ckpt))

    text = run("export onnx", UV + ["run", "--no-sync", "python", "tests/export_onnx.py", str(ckpt), str(OUT / "policy.onnx")], cwd=REPO)
    if "MISMATCH" in text:
        raise StepError("the exported .onnx does not match the PyTorch policy:\n" + text)
    shutil.copy2(ckpt, OUT / "last.pt")
    (OUT / "job.json").write_text(json.dumps({"job": JOB, "iterations": ITERATIONS, "checkpoint": ckpt.name, "crashes": n_crashes, "seconds": timings}))
    say("done: " + ckpt.name + " -> out/policy.onnx")


try:
    main()
except BaseException as exc:  # noqa: BLE001 - whatever happens, leave a readable reason behind
    traceback.print_exc()
    reason = str(exc) if isinstance(exc, StepError) else type(exc).__name__ + ": " + str(exc)
    (OUT / "error.txt").write_text(reason[-3000:])
    raise SystemExit(1)
finally:
    shutil.rmtree(REPO, ignore_errors=True)  # keep the kernel output small: only out/ stays
    AGENT_JSON.unlink(missing_ok=True)
`;

export function buildScript({ job, iterations, agentB64, dataset }) {
  // A function replacer, so "$" in any value can never be read as a replacement pattern.
  const values = {
    JOB: job,
    ITERATIONS: String(iterations),
    CKPT_FILE: CKPT_FILE,
    DATASET_SLUG: dataset,
    AGENT: agentB64,
  };
  return KERNEL_SCRIPT.replace(/@@([A-Z_]+)@@/g, (whole, key) =>
    key in values ? values[key] : whole,
  );
}

// ------------------------------------------------------------------ routes
async function readBody(request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_BODY_CHARS)
    throw new HttpError(413, "That is too large to send.");
  const raw = await request.text();
  if (raw.length > MAX_BODY_CHARS)
    throw new HttpError(413, "That is too large to send.");
  try {
    const body = JSON.parse(raw);
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {
    /* fall through */
  }
  throw new HttpError(400, "Send JSON like {agent, iterations}.");
}

async function startTraining(request, env, user) {
  const body = await readBody(request);
  const agent = slimAgent(body.agent);
  const asked = Number(body.iterations);
  const iterations = Math.min(
    MAX_ITERATIONS,
    Math.max(
      MIN_ITERATIONS,
      Number.isFinite(asked) ? Math.round(asked) : DEFAULT_ITERATIONS,
    ),
  );

  const current = await kernelStatus(env, user, "");
  if (current.state === "queued" || current.state === "running") {
    throw new HttpError(
      409,
      "A training job is already queued or running. Wait for it to finish.",
    );
  }

  const dataset = String(env.CKPT_DATASET || `${user}/${CKPT_DATASET_SLUG}`);
  const job = crypto.randomUUID();
  const script = buildScript({
    job,
    iterations,
    agentB64: await gzipBase64(JSON.stringify(agent)),
    dataset,
  });
  const shape = String(env.KAGGLE_MACHINE_SHAPE ?? "NvidiaTeslaT4").trim();

  const saved = await kaggle(env, "SaveKernel", {
    slug: `${user}/${KERNEL_SLUG}`,
    newTitle: KERNEL_TITLE,
    text: script,
    language: "python",
    kernelType: "script",
    isPrivate: true,
    enableGpu: true,
    enableTpu: false,
    enableInternet: true,
    datasetDataSources: [dataset],
    competitionDataSources: [],
    kernelDataSources: [],
    modelDataSources: [],
    categoryIds: [],
    sessionTimeoutSeconds: SESSION_TIMEOUT_S,
    ...(shape ? { machineShape: shape } : {}),
  });
  if (saved.error)
    throw new HttpError(502, `Kaggle: ${String(saved.error).slice(0, 300)}`);
  if (
    Array.isArray(saved.invalidDatasetSources) &&
    saved.invalidDatasetSources.length
  ) {
    throw new HttpError(
      502,
      `Kaggle could not use the dataset ${saved.invalidDatasetSources.join(", ")}. Create the private dataset "${CKPT_DATASET_SLUG}" first (see worker-train/README.md).`,
    );
  }
  const version =
    Number.isInteger(saved.versionNumber) && saved.versionNumber > 0
      ? saved.versionNumber
      : null;
  return {
    ok: true,
    job,
    version,
    iterations,
    crashes: agent.crashes.length,
    kernel: `https://www.kaggle.com/code/${user}/${KERNEL_SLUG}`,
  };
}

async function reportStatus(url, env, user) {
  const version = url.searchParams.get("version") || "";
  const st = await kernelStatus(env, user, version);
  const out = {
    state: st.state,
    raw: st.raw,
    kernel: `https://www.kaggle.com/code/${user}/${KERNEL_SLUG}`,
  };
  if (st.state === "error")
    out.message = await failureText(env, user, version, st.failure);
  return out;
}

async function sendModel(url, env, user, cors) {
  const version = url.searchParams.get("version") || "";
  const job = url.searchParams.get("job") || "";
  const st = await kernelStatus(env, user, version);
  if (st.state !== "complete")
    throw new HttpError(409, "The training run has not finished yet.");

  const files = await listOutput(env, user, version);
  const model = findFile(files, "policy.onnx");
  if (!model)
    throw new HttpError(
      502,
      "The run finished but its output has no policy.onnx.",
    );
  if (job) {
    // The status call can still describe the previous run for a moment after a push; the kernel stamps its output with the job id.
    const stamp = findFile(files, "job.json");
    let theirs = "";
    try {
      theirs =
        JSON.parse(stamp ? await readSmall(stamp.url, 4000) : "{}").job ?? "";
    } catch {
      /* unreadable stamp */
    }
    if (theirs !== job)
      throw new HttpError(
        409,
        "The finished model belongs to a different job.",
      );
  }

  let upstream;
  try {
    upstream = await fetch(model.url, { signal: AbortSignal.timeout(60_000) });
  } catch {
    throw new HttpError(504, "Kaggle did not deliver the model in time.");
  }
  if (!upstream.ok || !upstream.body)
    throw new HttpError(502, "Kaggle could not deliver the model.");
  const length = Number(upstream.headers.get("content-length") || 0);
  if (length > MODEL_MAX_BYTES)
    throw new HttpError(502, "The model file is unexpectedly large.");
  const headers = {
    ...cors,
    "content-type": "application/octet-stream",
    "content-disposition": 'attachment; filename="policy.onnx"',
    "cache-control": "no-store",
  };
  if (length) headers["content-length"] = String(length);
  return new Response(upstream.body, { status: 200, headers });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const originOk = allowedOrigins(env).includes(origin);
    const cors = originOk
      ? {
          "access-control-allow-origin": origin,
          vary: "Origin",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type, x-pass",
          "access-control-max-age": "600",
        }
      : { vary: "Origin" };

    if (request.method === "OPTIONS")
      return new Response(null, {
        status: originOk ? 204 : 403,
        headers: cors,
      });
    // A browser on another website is refused. No Origin header (curl, scripts) is fine: the password decides.
    if (origin && !originOk)
      return json(
        403,
        { error: "This site is not allowed to use the training service." },
        cors,
      );

    try {
      const url = new URL(request.url);
      const route = url.pathname.replace(/\/+$/, "") || "/";
      const known = { "/train": "POST", "/status": "GET", "/model": "GET" };
      if (!(route in known)) return json(404, { error: "Not found." }, cors);
      if (
        request.method !== known[route] &&
        !(known[route] === "GET" && request.method === "HEAD")
      ) {
        return json(
          405,
          { error: `Use ${known[route]} for ${route}.` },
          { ...cors, allow: known[route] },
        );
      }

      if (env.LIMITER) {
        const { success } = await env.LIMITER.limit({
          key: request.headers.get("CF-Connecting-IP") || "unknown",
        });
        if (!success)
          return json(
            429,
            { error: "Too many requests. Wait a minute and try again." },
            { ...cors, "retry-after": "60" },
          );
      }

      const user = kaggleUser(env); // also checks that every secret is set
      if (
        !(await samePassword(
          request.headers.get("X-Pass") || "",
          String(env.TRAIN_PASSWORD),
        ))
      ) {
        return json(401, { error: "Wrong password." }, cors);
      }

      if (route === "/train")
        return json(200, await startTraining(request, env, user), cors);
      if (route === "/status")
        return json(200, await reportStatus(url, env, user), cors);
      return await sendModel(url, env, user, cors);
    } catch (e) {
      if (e instanceof HttpError)
        return json(e.status, { error: e.message }, cors);
      // Nothing is logged with the request or the credentials in it, only the kind of failure.
      console.error(
        "unexpected failure",
        e instanceof Error ? e.name : typeof e,
      );
      return json(
        500,
        { error: "The training service hit an unexpected error." },
        cors,
      );
    }
  },
};
