# Deploy the AI relay (optional)

The website never sees the Gemini key. A small Cloudflare Worker holds it. Setup takes about five minutes; follow [`worker/README.md`](https://github.com/vybex-dev/riglab/blob/main/worker/README.md).

The Worker has two routes, each with its own fixed instruction: the challenge route (ground type, sizes, grip) and `POST /room` (room size, furniture counts, people count, never positions). Redeploy the Worker after updating, or the site falls back to its built-in rules for room sentences.

| Protection | Detail |
|---|---|
| Secret key | stored as a Cloudflare secret, never in the repo or browser |
| Origin allow-list | other websites are refused (this alone does not stop a scripted client faking the header) |
| Rate limit | 8 requests per minute per visitor, per Cloudflare location (approximate), shared by both routes |
| Size limits | 500 characters of text, about 1 MB of image, JPEG / PNG / WebP only |
| Fixed jobs only | each route's instruction lives in the Worker, so the relay cannot be used as a general Gemini proxy |
| Constrained output | fixed schema; unknown fields are dropped and strings are sanitised |
| Privacy | photos are shrunk to 768 px and re-encoded in the browser, which strips camera, date and GPS metadata before upload |

Set a spend or quota cap on the Gemini key's project as the final safety net.
