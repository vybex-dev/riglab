# riglab-train worker (cloud training)

Lets the **Train from these crashes** card on the Auto agent page start a Kaggle GPU run, follow it, and bring the new
`policy.onnx` back. Kaggle credentials live only in this worker (as secrets). The website only ever knows the worker URL
and the password you type.

```
browser (Auto agent page)                this worker                          Kaggle
  POST /train {agent, iterations} ─────►  checks X-Pass, slims the export ──►  push private GPU script kernel
  GET  /status  every 30 s ────────────►  asks for the run's status ─────────►  queued / running / complete / error
  GET  /model   when complete ─────────►  streams out/policy.onnx back ◄─────── kernel output
```

The kernel (`<your-user>/riglab-train`, private, one new version per job) does: `pip install uv`, clone the riglab repo,
write the agent export, `uv sync`, `tests/build_practice_set.py`, resume from `model_8250.pt` (from your `riglab-ckpt`
dataset), `uv run train Riglab-Velocity-Rough ... --agent.resume True --agent.max-iterations N`,
`tests/export_onnx.py`, then keep only `out/policy.onnx`, `out/last.pt` and two small text files.
It uses the Kaggle session recipe from `VERSIONS.md` (`UV_PROJECT_ENVIRONMENT=/tmp/venv`, `UV_LINK_MODE=copy`).

## Routes

All routes except `OPTIONS` need the header `X-Pass: <TRAIN_PASSWORD>`.

| Route | What it does |
|---|---|
| `POST /train` | body `{agent, iterations}`. `iterations` is clamped to 50 to 1500. Answers `409` if a job is queued or running. Returns `{job, version, iterations, crashes, kernel}`. |
| `GET /status?job=&version=` | `{state: idle / queued / running / complete / error, message?}`. `job` and `version` are what `POST /train` returned; both are optional for curl. |
| `GET /model?job=&version=` | the finished `policy.onnx` (binary). `409` if the run is not finished or belongs to another job. |
| `OPTIONS` | CORS preflight (no password: browsers cannot attach headers to it). |

CORS is limited to the sites in `ALLOWED_ORIGINS` (default `https://vybex-dev.github.io`). A request that carries a
different `Origin` gets `403`. curl sends no `Origin`, so it is allowed through, and the password is the real lock.

The page sends only the fall records from the export (the per-fall frame traces are left out, `build_practice_set.py`
does not read them). The worker drops them again, so a full export file also works, up to 1.5 MB.

## One-time setup

### 1. Kaggle

1. Make or use a Kaggle account and **verify your phone number** (Kaggle only gives GPU and internet to verified accounts;
   the run needs both): kaggle.com, Settings, Phone verification.
2. Create an API credential: kaggle.com, Settings, API. The classic key (a `kaggle.json` with `username` and `key`) is what
   this worker is written for. Keep the file private.
3. Create the **private dataset `riglab-ckpt`** that holds your starting checkpoint:
   - kaggle.com, Datasets, New Dataset.
   - Upload `model_8250.pt` (the Phase 3 checkpoint you trained on, from your Mac or an earlier Kaggle output).
   - Title it exactly `riglab-ckpt` (so its address is `<your-user>/riglab-ckpt`), visibility **Private**, Create.
   - Or with the CLI: put `model_8250.pt` in a folder with a `dataset-metadata.json`
     (`{"title": "riglab-ckpt", "id": "<your-user>/riglab-ckpt", "licenses": [{"name": "CC0-1.0"}]}`), then
     `kaggle datasets create -p <folder>` (private is the default).
   - Use another dataset name or owner? Set `CKPT_DATASET` in `wrangler.toml`.
4. Training starts from that file every time, so your bundled policy is never overwritten.

### 2. Cloudflare Worker (inside this `worker-train/` folder)

```
npx wrangler login
npx wrangler secret put KAGGLE_USERNAME     # your Kaggle username
npx wrangler secret put KAGGLE_KEY          # the "key" from kaggle.json
npx wrangler secret put TRAIN_PASSWORD      # any long password you will type on the page
npx wrangler deploy
```

`wrangler deploy` prints the address, like `https://riglab-train.<your-account>.workers.dev`. The three secrets are never
written to a file and never printed. Do not commit them. To change one, run its `secret put` again.

`wrangler.toml` has a rate limit (30 calls a minute per visitor) with `namespace_id = "5102"`. The ids must be unique in
your Cloudflare account; if `deploy` complains, pick another number. The existing `worker/` uses 5101.

## Test it with curl

Set two variables first (use your real address and password):

```
URL=https://riglab-train.<your-account>.workers.dev
PASS='your TRAIN_PASSWORD'
```

Wrong password must give `401`:

```
curl -s -i $URL/status -H "X-Pass: wrong"
```

Status (`{"state":"idle", ...}` before the first run):

```
curl -s $URL/status -H "X-Pass: $PASS"
```

Start a 50-iteration run from an Auto agent export (`jq` removes the frame traces so the file is small; any export with
at least one fall will do):

```
jq -c '{agent: {schema: 1, crashes: [.crashes[] | .last2s = []]}, iterations: 50}' riglab_agent_YOUR_EXPORT.json \
  | curl -s $URL/train -H "X-Pass: $PASS" -H "content-type: application/json" --data-binary @-
```

It answers `{"ok":true,"job":"...","version":N,...}`. Start it again while it runs: `409`. Follow it, using the `job` and
`version` from the answer (leave them out to ask about the newest run):

```
curl -s "$URL/status?job=JOB&version=N" -H "X-Pass: $PASS"
```

When it says `complete`, download the model and check it is an ONNX file of roughly 1 MB:

```
curl -s "$URL/model?job=JOB&version=N" -H "X-Pass: $PASS" -o policy.onnx && ls -l policy.onnx
```

Browser rules (a different website must be refused):

```
curl -s -i -X OPTIONS $URL/train -H "Origin: https://vybex-dev.github.io" -H "Access-Control-Request-Method: POST"
curl -s -i -X OPTIONS $URL/train -H "Origin: https://example.com" -H "Access-Control-Request-Method: POST"
```

The first returns `204` with `access-control-allow-origin`; the second returns `403`.

A run takes roughly 5 to 10 minutes of setup plus 1.5 to 3 s per iteration (an estimate, not measured on riglab). If it
fails, `/status` shows the last lines of the failing step, and the full log is at
`https://www.kaggle.com/code/<your-user>/riglab-train`.

## Local testing

Add `,http://localhost:5173` to `ALLOWED_ORIGINS` in `wrangler.toml` while you run `npm run dev`, and take it out again
before the final deploy.

## What protects it, honestly

- Kaggle keys and the password are Cloudflare secrets. Nothing is logged with a request, and nothing secret is put in the
  Kaggle script (it only holds the agent export, which is not secret).
- Every route needs the password (compared in constant time). Other websites are refused by the Origin check, which a
  script that fakes the header would not be stopped by; the password and rate limit are what hold.
- One fixed job: the worker can only start the fixed training script. The agent export is data inside it
  (gzip + base64), never code. Iterations are clamped, one job at a time.
- The free Workers plan allows 10 ms of CPU per request, so the body limit is 1.5 MB.
- Set a Kaggle GPU-hours habit: each run uses your weekly GPU quota.

## Needs checking (not tested against live Kaggle or Cloudflare)

The Kaggle documentation only describes the `kaggle` command line, not the web address behind it. The routes below were
read from the source of the official CLI (`kaggle` 2.2.5 and `kagglesdk` 0.1.39) and tested here only against a mock.

1. Routes: `POST https://api.kaggle.com/v1/kernels.KernelsApiService/{SaveKernel, GetKernelSessionStatus, ListKernelSessionOutput}`
   with a JSON body. `KAGGLE_API_BASE` (a plain variable) can point somewhere else if Kaggle moves them.
2. Auth: the classic username and key as HTTP Basic (what the CLI does for `kaggle.json`). A key starting with `KGAT_`
   is sent as a Bearer token; that prefix is an assumption.
3. The status words (`QUEUED`, `RUNNING`, `COMPLETE`, `ERROR`, `CANCEL_*`) and that a kernel that was never pushed answers 404 or
   403 (both are treated as "idle"). An unknown word is shown as running.
4. `SaveKernel` returns `versionNumber` and the status/output calls accept `versionLabel: "v<N>"`. If not, the page still
   works through the job stamp in `out/job.json`.
5. The output listing keeps files from a failed run, so `out/error.txt` can be shown. If not, you see Kaggle's own failure message.
6. The `machineShape` `NvidiaTeslaT4` and `sessionTimeoutSeconds` (3 hours) are accepted for script kernels.
7. The dataset appears under `/kaggle/input/`. The script searches there for `model_8250.pt`, so the exact mount path does not matter.
8. The rate-limit binding id `5102` is free in your account.
