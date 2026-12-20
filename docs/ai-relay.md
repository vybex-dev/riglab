# Deploy the AI relay (optional)

The website never sees the Gemini key. A small Cloudflare Worker holds it. Setup takes about five minutes; follow [`worker/README.md`](https://github.com/vybex-dev/riglab/blob/main/worker/README.md).

The Worker has two routes, each with its own fixed instruction: the challenge route (ground type, sizes, grip) and `POST /room` (room size, furniture counts, people count, never positions). Redeploy the Worker after updating, or the site falls back to its built-in rules for room sentences.

| Protection | Detail |
|---|---|
| Secret key | stored as a Cloudflare secret, never in the repo or browser |
| Origin allow-list | other websites are refused (this alone does not stop a scripted client faking the header) |
| Signed token (optional) | with `TOKEN_SECRET` set, both routes need an `x-riglab-token` from `POST /token`: HMAC-SHA256, valid 5 minutes, tied to the site's origin |
| Turnstile (optional) | with `TURNSTILE_SECRET` set, `POST /token` is only answered after a Cloudflare Turnstile check |
| Rate limit | 8 requests per minute per visitor, per Cloudflare location (approximate), shared by both routes |
| Size limits | 500 characters of text, about 1 MB of image, JPEG / PNG / WebP only |
| Fixed jobs only | each route's instruction lives in the Worker, so the relay cannot be used as a general Gemini proxy |
| Constrained output | fixed schema; unknown fields are dropped and strings are sanitised |
| Privacy | photos are shrunk to 768 px and re-encoded in the browser, which strips camera, date and GPS metadata before upload |

Set a spend or quota cap on the Gemini key's project as the final safety net.

## Turn on the token and the human check

Both are off until you set their secrets, so the site keeps working while you switch over.

```bash
cd worker
npx wrangler secret put TOKEN_SECRET        # any long random string, for example: openssl rand -hex 32
npx wrangler deploy
```

The website asks `POST /token` for a token on its first AI call and sends it with every call after that. If a call comes back `401`, it fetches a fresh one.

For the human check, create a Turnstile widget in the Cloudflare dashboard (Managed or Invisible mode, hostname = your site). Then:

```bash
npx wrangler secret put TURNSTILE_SECRET    # the widget's secret key
VITE_TURNSTILE_SITEKEY=<the widget's site key> npm run build   # in web/; also set it as a repository variable for the Pages build
```

Set the site key in the build **before** you set `TURNSTILE_SECRET`, otherwise the website cannot get a token and the AI box stops working. Test the Worker side with `node worker/test/guard_check.mjs`.
