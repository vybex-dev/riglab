# riglab-og: preview cards for shared links

A shared riglab link (`?c=...`) opens a static page, so every link looks the same to a chat app: one generic title, no picture. This worker fixes that. It serves a small page for each link with Open Graph tags and a picture of **that** ground, then sends the reader on to the app.

```
pasted link ──> https://riglab-og.<you>.workers.dev/s/challenge?c=...
                   │  chat apps read the tags and show the card
                   └─ people are sent on to  https://<you>.github.io/riglab/?c=...#/challenge
```

| Route | Returns |
|---|---|
| `GET /s/challenge?...`, `GET /s/compare?...` | HTML with `og:` and `twitter:` tags, then a redirect to the app |
| `GET /og/challenge.png?...`, `GET /og/compare.png?...` | the 1200 x 630 card (PNG) |
| anything else | a one-line text page |

## What the card shows, and what it does not

It shows the ground (stairs, slope, mountain, rough, flat, or a custom course laid end to end), drawn to scale beside a 1.2 m robot; speed, grip and seed; the policy id; and whether the link pushes past the trained range.

It does **not** show a score or a fall. A link rebuilds the scene, not the run (see [Share links](../docs/share-links.md)), so there is no result to put on it. Putting a result on a card needs the result in the link first.

The bumps on rough ground and mountains are drawn from the link's seed by a small generator in `src/profile.js`. The same link always gives the same card, but it is an illustration, not the simulator's exact mesh.

## Safety of the public endpoint

- Everything in a link is untrusted. `src/model.js` runs it through the app's own `cleanChallenge` / `cleanCourse`, and the card, the tags and the redirect are built from the **cleaned** values. The redirect target is re-encoded from them, never copied from the request.
- Card text is rendered by satori as shapes, not parsed as markup. Every tag value is HTML-escaped.
- Bad links redirect to the app's front page. Other methods get 405.
- A render is cached by the cleaned link for 30 days, so repeated hits cost nothing.

There is no rate limit on first renders. If someone floods it with new links, add a `[[ratelimits]]` binding the way `worker/wrangler.toml` does.

## Set it up

```bash
cd worker-og
npm ci
npm test                      # pure parts + real PNG renders into out/ (look at them)
# edit wrangler.toml: APP_URL = your site, with a trailing slash
npx wrangler login
npx wrangler deploy           # prints https://riglab-og.<you>.workers.dev
```

Then tell the app about it. In the GitHub repo: **Settings > Secrets and variables > Actions > Variables > New repository variable**, name `SHARE_ORIGIN`, value the worker address (no trailing slash). The next Pages build makes every **Copy link** button copy the worker's link. For a local build: `VITE_SHARE_ORIGIN=https://riglab-og.<you>.workers.dev npm run dev`. Leave it unset and nothing changes: links stay the plain app links.

## Cost and limits to check before you rely on it

- The bundle is about 4.7 MiB (1.8 MiB gzipped) because it carries satori's layout engine, the resvg renderer and two fonts. That fits the Workers paid limit; check it against the current free-plan size limit.
- A cold render took about 0.5 s of wall time in a local workerd run; a cached one about 15 ms. Rendering is CPU-heavy WebAssembly work. If the free plan's per-request CPU limit is below that, renders will fail there, and the paid plan is what the project needs for this worker. I could not measure Cloudflare's own CPU accounting from a local run, so measure it after the first deploy (`npx wrangler tail`).
- Chat apps cache a card by its URL. When the design changes, bump `CARD_VERSION` in `src/index.js`.

## Changing the card

`src/card.js` is the layout, `src/profile.js` the ground drawing, `src/model.js` what is read from a link. Run `npm test`, open `out/*.png`, and check every preset still looks right. satori notes that cost an hour once: it defaults to `box-sizing: content-box`, so the root sets `border-box`; it does not read three-value `padding` shorthands, so paddings are written out; every multi-child `div` needs `display: flex`.
