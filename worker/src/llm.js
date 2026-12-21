// One call to the AI: Gemini first; Groq when Gemini fails, is slow or has hit its limit (if GROQ_API_KEY is set).
const lower = (s) =>
  Array.isArray(s) ? s.map(lower) : s && typeof s === "object"
    ? Object.fromEntries(Object.entries(s).map(([k, v]) => [k, k === "type" && typeof v === "string" ? v.toLowerCase() : lower(v)]))
    : s;

async function post(fetchImpl, url, headers, body, ms) {
  try {
    const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) });
    if (!res.ok) return { status: res.status };
    return { data: await res.json().catch(() => null) };
  } catch {
    return { status: 504 };
  }
}

/** Returns { text } or { status, empty }. The providers' own error text is never passed on. */
export async function generate(env, o, fetchImpl = fetch) {
  let failed = { status: 500 };
  if (env.GEMINI_API_KEY) {
    const model = encodeURIComponent(env.GEMINI_MODEL || "gemini-3.5-flash-lite");
    const r = await post(fetchImpl, `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { "x-goog-api-key": env.GEMINI_API_KEY }, {
      systemInstruction: { parts: [{ text: o.system }] },
      contents: [{ role: "user", parts: o.parts }],
      generationConfig: { temperature: o.temperature, maxOutputTokens: o.maxTokens, responseMimeType: "application/json", responseSchema: o.schema },
    }, env.GROQ_API_KEY ? o.firstMs : o.ms);
    const text = r.data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("");
    if (text) return { text };
    failed = r.status ? { status: r.status } : { status: 502, empty: true };
  }
  if (!env.GROQ_API_KEY) return failed;
  const model = env.GROQ_MODEL || "qwen/qwen3.8-27b";
  const r = await post(fetchImpl, "https://api.groq.com/openai/v1/chat/completions", { authorization: `Bearer ${env.GROQ_API_KEY}` }, {
    model,
    temperature: o.temperature,
    max_completion_tokens: o.maxTokens,
    response_format: { type: "json_object" },
    ...(model.startsWith("qwen/") ? { reasoning_effort: "none" } : {}),
    messages: [
      { role: "system", content: `${o.system}\nAnswer with one JSON object matching this schema:\n${JSON.stringify(lower(o.schema))}` },
      {
        role: "user",
        content: o.parts.map((p) => (p.inline_data ? { type: "image_url", image_url: { url: `data:${p.inline_data.mime_type};base64,${p.inline_data.data}` } } : { type: "text", text: p.text })),
      },
    ],
  }, o.ms - (env.GEMINI_API_KEY ? o.firstMs : 0));
  const text = r.data?.choices?.[0]?.message?.content;
  return text ? { text } : r.status ? { status: r.status } : { status: 502, empty: true };
}
