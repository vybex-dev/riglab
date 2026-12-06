# riglab-gemini worker (Phase 5, step 1)

Keeps the Gemini key off the website. The website calls this worker; the worker calls Gemini.

## One-time setup (Mac terminal, inside this `worker/` folder)

1. Get a Gemini key: https://aistudio.google.com/apikey (create a key; keep it private).
   In Google AI Studio / Cloud, set a spending or quota cap on that key's project if you can.
2. Make a free Cloudflare account: https://dash.cloudflare.com/sign-up
3. Log in from the terminal:  `npx wrangler login`
4. Edit `wrangler.toml`: in `ALLOWED_ORIGINS`, replace `https://YOUR-NAME.github.io` with your real site
   (scheme + host only, e.g. `https://indra.github.io`, no path). Keep `http://localhost:5173` while testing.
5. Store the key as a secret (it asks you to paste it; it is never written to a file):
   `npx wrangler secret put GEMINI_API_KEY`
6. Deploy:  `npx wrangler deploy`
   It prints a URL like `https://riglab-gemini.<your-account>.workers.dev`. Save it.

## Test it

Allowed site (should print a short JSON reply):

    curl -s https://riglab-gemini.<your-account>.workers.dev \
      -H "Origin: http://localhost:5173" -H "content-type: application/json" \
      -d '{"text":"six stairs going up"}'

Other site (should print 403 "This site is not allowed"):

    curl -s -i https://riglab-gemini.<your-account>.workers.dev \
      -H "Origin: https://example.com" -H "content-type: application/json" -d '{"text":"hi"}'

## What protects it, honestly

- The key is a Cloudflare secret. It is not in the repo, the website or the browser.
- Browsers on other websites are refused (Origin check). A script that fakes the Origin header is NOT stopped
  by this check, so the other layers matter:
- Rate limit: 8 calls per minute per visitor, counted per Cloudflare location (approximate, not exact).
- Size limits: 500 characters of text, about 1 MB of photo, JPEG/PNG/WebP only.
- One fixed job: the instruction lives in the worker, so the site cannot ask Gemini anything else.
- Google's own quota/spend cap on the key is the final safety net. Set one.
- Never commit the key. If it ever leaks, delete it in AI Studio and run step 5 again with a new one.
