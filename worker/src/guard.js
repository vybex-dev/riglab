// Relay hardening (roadmap item 12): a short-lived signed token, and an optional Turnstile check.
//
// Why: the origin allow-list alone only stops other *browsers*. A script can send any Origin header.
// A token from POST /token has to be fetched first, expires in minutes, and (when Turnstile is on)
// is only handed out to a visitor who passed the Cloudflare challenge. That makes bulk abuse of the
// Gemini key much more expensive than a single curl loop.
//
// Both parts are OPT-IN so the live site keeps working until you switch them on:
//   TOKEN_SECRET      (wrangler secret)  -> POST / and POST /room need a valid x-riglab-token header
//   TURNSTILE_SECRET  (wrangler secret)  -> POST /token needs a passed Turnstile widget token
// With neither set, nothing here changes behaviour.

export const TOKEN_TTL_S = 300;
const enc = new TextEncoder();

const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sign(secret, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

/** Compare two hex strings without stopping at the first difference. */
function sameHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const tokenRequired = (env) => Boolean(env.TOKEN_SECRET);
export const turnstileRequired = (env) => Boolean(env.TURNSTILE_SECRET);

/** Make a token "<expiry>.<nonce>.<hmac>". It is tied to the site's origin, so it cannot be reused from another site. */
export async function issueToken(env, origin, nowS = Math.floor(Date.now() / 1000)) {
  const exp = nowS + TOKEN_TTL_S;
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(8)));
  const mac = await sign(env.TOKEN_SECRET, `${exp}.${nonce}.${origin}`);
  return { token: `${exp}.${nonce}.${mac}`, expires_in: TOKEN_TTL_S };
}

/** True only for an unexpired token made by this Worker for this origin. */
export async function verifyToken(env, token, origin, nowS = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string" || token.length > 200) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [expText, nonce, mac] = parts;
  const exp = Number(expText);
  if (!Number.isInteger(exp) || exp < nowS || exp > nowS + TOKEN_TTL_S + 5) return false;
  if (!/^[0-9a-f]{16}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(mac)) return false;
  return sameHex(mac, await sign(env.TOKEN_SECRET, `${exp}.${nonce}.${origin}`));
}

/** Ask Cloudflare whether the Turnstile widget token is real. Any failure counts as "no". */
export async function verifyTurnstile(env, widgetToken, ip, fetchImpl = fetch) {
  if (typeof widgetToken !== "string" || !widgetToken || widgetToken.length > 2048) return false;
  try {
    const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: widgetToken });
    if (ip && ip !== "unknown") form.set("remoteip", ip);
    const res = await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json();
    return data?.success === true;
  } catch {
    return false;
  }
}
