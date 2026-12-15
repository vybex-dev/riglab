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

## The room route (Room safety tab)

The Room safety tab uses a second route on the same Worker: `POST /room`. It has its own fixed instruction
(`src/room.js`): the model may only return the room size, how many tables, chairs, sofas, shelves, plants and boxes,
how many people, and whether there is a second floor (how high, reached by stairs or a ramp). It never returns positions; the website's code places everything. Any other field the model
sends is dropped. The origin check, rate limit (shared with the challenge route) and size limits are the same.

Until this version is deployed, the old Worker answers `/room` with a challenge and no room. The page notices, says
"the AI service has not been updated with the room route yet", and reads the sentence with its built-in rules instead.

Deploy (your key and `ALLOWED_ORIGINS` are already stored, so only this is needed):

    cd worker
    npx wrangler deploy

Test it (use your real site after `Origin:`; for local development use `http://localhost:5173`):

    curl -s -X POST https://riglab-gemini.<your-account>.workers.dev/room \
      -H "Origin: http://localhost:5173" -H "content-type: application/json" \
      -d '{"text":"a 5 by 5 m room with 2 people, 2 chairs and 1 table"}'

To test the second-floor fields, use a sentence like `a 6 by 8 m room with a second floor 60 cm up reached by a ramp`:
the answer should contain `"second_floor":true,"floor_height_m":0.6,"link":"ramp"`.

It should print JSON that starts `{"room":{"room_width_m":5,"room_depth_m":5,...` with `"table":1`, `"chair":2`,
`"people":2` and nulls for what the sentence did not mention. Then press **Build room** in the page: the note under the
button should say "Read by the AI".

If it does not work:

- `403 This site is not allowed`: the site is not in `ALLOWED_ORIGINS` in `wrangler.toml`.
- `429`: more than 8 calls a minute; wait a minute.
- `502` with "refused the request" and a `status`: Gemini said no (for example a wrong model name in `GEMINI_MODEL`
  or the key's quota is used up). Google's own message is deliberately not passed on; look at `npx wrangler tail`.
- The page keeps saying "has not been updated": you deployed from the wrong folder, or the page's `VITE_AI_URL`
  points at a different Worker than the one you deployed.

## What protects it, honestly

- The key is a Cloudflare secret. It is not in the repo, the website or the browser.
- Browsers on other websites are refused (Origin check). A script that fakes the Origin header is NOT stopped
  by this check, so the other layers matter:
- Rate limit: 8 calls per minute per visitor, counted per Cloudflare location (approximate, not exact).
- Size limits: 500 characters of text, about 1 MB of photo, JPEG/PNG/WebP only.
- One fixed job: the instruction lives in the worker, so the site cannot ask Gemini anything else.
- Google's own quota/spend cap on the key is the final safety net. Set one.
- Never commit the key. If it ever leaks, delete it in AI Studio and run step 5 again with a new one.
