// Phase 5, step 1: a small relay between the website and Gemini.
//
// What it guarantees:
//   - the Gemini key lives only here (a Cloudflare secret), never in the website
//   - only the sites in ALLOWED_ORIGINS get an answer (browsers on other sites are refused)
//   - requests are small, shaped and rate limited
//   - it can only do ONE job: turn a sentence/photo into a challenge. The instruction is fixed
//     here, so the site cannot use it as a general Gemini proxy.
//
// Step 1 ships with a TEST instruction (it just replies). Step 2 replaces INSTRUCTION with the
// real "fill the challenge fields" prompt and schema.

const MAX_TEXT_CHARS = 500;
const MAX_IMAGE_BASE64_CHARS = 1_400_000; // about 1 MB of image after the browser shrinks it
const MAX_BODY_CHARS = MAX_IMAGE_BASE64_CHARS + 5_000;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const GEMINI_TIMEOUT_MS = 20_000;

const INSTRUCTION =
  'You are a test endpoint. Reply with JSON only: {"reply": "<one short friendly sentence about the input>"}.';

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const ok = allowedOrigins(env).includes(origin);
    const cors = ok
      ? { "access-control-allow-origin": origin, vary: "Origin", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "600" }
      : { vary: "Origin" };

    if (request.method === "OPTIONS") return new Response(null, { status: ok ? 204 : 403, headers: cors });
    if (!ok) return json(403, { error: "This site is not allowed to use the service." }, cors);
    if (request.method !== "POST") return json(405, { error: "Use POST." }, cors);
    if (!env.GEMINI_API_KEY) return json(500, { error: "The service is not set up yet (no key)." }, cors);

    // Rate limit first, so refused requests cost almost nothing.
    const who = request.headers.get("CF-Connecting-IP") || "unknown";
    if (env.LIMITER) {
      const { success } = await env.LIMITER.limit({ key: who });
      if (!success) return json(429, { error: "Too many requests. Wait a minute and try again." }, { ...cors, "retry-after": "60" });
    }

    // Read a bounded body.
    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > MAX_BODY_CHARS) return json(413, { error: "Request too large." }, cors);
    const raw = await request.text();
    if (raw.length > MAX_BODY_CHARS) return json(413, { error: "Request too large." }, cors);

    let input;
    try {
      input = JSON.parse(raw);
    } catch {
      return json(400, { error: "Send JSON." }, cors);
    }
    const text = typeof input.text === "string" ? input.text.trim().slice(0, MAX_TEXT_CHARS) : "";
    const image = input.image && typeof input.image === "object" ? input.image : null;
    if (image && (!IMAGE_TYPES.includes(image.mime) || typeof image.data !== "string" || image.data.length > MAX_IMAGE_BASE64_CHARS || !/^[A-Za-z0-9+/=]+$/.test(image.data))) {
      return json(400, { error: "The photo must be a small JPEG, PNG or WebP." }, cors);
    }
    if (!text && !image) return json(400, { error: "Send a sentence or a photo." }, cors);

    const parts = [];
    if (text) parts.push({ text });
    if (image) parts.push({ inline_data: { mime_type: image.mime, data: image.data } });

    let reply;
    try {
      reply = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.GEMINI_MODEL || "gemini-3.5-flash-lite")}:generateContent`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: INSTRUCTION }] },
            contents: [{ role: "user", parts }],
            generationConfig: { temperature: 0.2, maxOutputTokens: 400, responseMimeType: "application/json" },
          }),
          signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
        },
      );
    } catch {
      return json(504, { error: "The AI service did not answer in time." }, cors);
    }
    if (!reply.ok) {
      // Never pass Google's error text on: it can name the project or the key.
      return json(502, { error: "The AI service refused the request.", status: reply.status }, cors);
    }
    const data = await reply.json().catch(() => null);
    const out = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ?? "";
    if (!out) return json(502, { error: "The AI service returned nothing." }, cors);
    return json(200, { text: out }, cors);
  },
};
