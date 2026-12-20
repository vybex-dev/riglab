// riglab-og: link previews for shared riglab links.
//
//   GET /s/<route>?c=...   a tiny HTML page with Open Graph tags that sends people on to the app.
//                          Chat apps and social sites read the tags; people never see the page.
//   GET /og/<route>.png    the 1200 x 630 card that page points at.
//
// Why a worker: the app is a static site on GitHub Pages, so every ?c= link serves the same
// index.html and a crawler would see one generic preview for all of them.
import { Resvg, initWasm } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import satori, { init as initSatori } from "satori/standalone";
import layoutWasm from "satori/layout.wasm";
import inter400 from "@fontsource/inter/files/inter-latin-400-normal.woff";
import inter700 from "@fontsource/inter/files/inter-latin-700-normal.woff";
import { renderCardSvg } from "./card.js";
import { cardModel, cardText } from "./model.js";

/** Bump when the card's design changes, so chat apps that cached the old picture fetch the new one. */
const CARD_VERSION = "1";
const ROUTES = new Set(["challenge", "compare"]);

const fonts = [
  { name: "Inter", data: inter400, weight: 400, style: "normal" },
  { name: "Inter", data: inter700, weight: 700, style: "normal" },
];
let ready;
const init = () => (ready ??= Promise.all([initSatori(layoutWasm), initWasm(resvgWasm)]));

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const appUrl = (env, m) => `${String(env.APP_URL).replace(/\/?$/, "/")}${m.query}#/${m.route}`;

function sharePage(env, origin, m) {
  const { title, description } = cardText(m);
  const image = `${origin}/og/${m.route}.png${m.query}${m.query ? "&" : "?"}v=${CARD_VERSION}`;
  const target = appUrl(env, m);
  const alt = `Side view of the ground: ${m.sub}, with a 1.2 m humanoid robot at the start.`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="riglab">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(`${origin}/s/${m.route}${m.query}`)}">
<meta property="og:image" content="${esc(image)}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(alt)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${esc(image)}">
<link rel="canonical" href="${esc(target)}">
<meta http-equiv="refresh" content="0;url=${esc(target)}">
</head><body>
<p><a href="${esc(target)}">Open this in riglab</a></p>
<script>location.replace(${JSON.stringify(target).replace(/</g, "\\u003c")})</script>
</body></html>`;
}

async function renderPng(model) {
  await init();
  const svg = await renderCardSvg(satori, fonts, model);
  return new Resvg(svg, { fitTo: { mode: "width", value: 1200 } }).render().asPng();
}

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    const url = new URL(request.url);
    const page = /^\/s\/([a-z]+)$/.exec(url.pathname);
    const png = /^\/og\/([a-z]+)\.png$/.exec(url.pathname);

    if (!page && !png) {
      return new Response("riglab-og: link previews for riglab share links.\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    const route = (page ?? png)[1];
    if (!ROUTES.has(route)) return new Response("Not found", { status: 404 });

    const model = cardModel(url.search, route);
    if (!model) {
      // A link with nothing valid in it: send people to the app's front page, with no preview.
      return Response.redirect(String(env.APP_URL), 302);
    }

    if (page) {
      return new Response(sharePage(env, url.origin, model), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" },
      });
    }

    // The card depends only on the cleaned link, so key the cache on that: two spellings of the
    // same challenge share one render.
    const cache = caches.default;
    const key = new Request(`${url.origin}/og/${route}.png${model.query}${model.query ? "&" : "?"}v=${CARD_VERSION}`);
    const hit = await cache.match(key);
    if (hit) return hit;
    const bytes = await renderPng(model);
    const res = new Response(bytes, {
      headers: { "content-type": "image/png", "cache-control": "public, max-age=2592000" },
    });
    ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  },
};
