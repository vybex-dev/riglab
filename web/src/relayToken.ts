// Gets the short-lived token the relay Worker asks for (see worker/src/guard.js), and, if a
// Turnstile site key is configured, passes the Cloudflare human check first.
//
// Why a separate file: askAi.ts and roomAi.ts both call the Worker and both need the same header.
// If the Worker has not switched the token on, POST /token answers { token: null } and nothing is
// sent, so this stays harmless until you turn the feature on.
const SITE_KEY: string = import.meta.env.VITE_TURNSTILE_SITEKEY || "";
const SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

type TurnstileApi = { render: (el: HTMLElement, o: Record<string, unknown>) => string; remove: (id: string) => void };
let cached: { token: string; until: number } | null = null;
let pending: Promise<string | null> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  const w = window as unknown as { turnstile?: TurnstileApi };
  if (w.turnstile) return Promise.resolve(w.turnstile);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = SCRIPT;
    s.async = true;
    s.onload = () => (w.turnstile ? resolve(w.turnstile) : reject(new Error("no turnstile")));
    s.onerror = () => reject(new Error("turnstile blocked"));
    document.head.appendChild(s);
  });
}

/** Run the (usually invisible) human check and return its one-time token. */
async function humanCheck(): Promise<string> {
  const api = await loadTurnstile();
  const box = document.createElement("div");
  document.body.appendChild(box);
  return new Promise((resolve, reject) => {
    const id = api.render(box, {
      sitekey: SITE_KEY,
      callback: (t: string) => { api.remove(id); box.remove(); resolve(t); },
      "error-callback": () => { api.remove(id); box.remove(); reject(new Error("human check failed")); },
    });
  });
}

async function fetchToken(baseUrl: string): Promise<string | null> {
  const body: Record<string, string> = {};
  if (SITE_KEY) body.turnstile = await humanCheck();
  const res = await fetch(baseUrl.replace(/\/+$/, "") + "/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) return null;
  if (typeof data.token === "string") {
    cached = { token: data.token, until: Date.now() + Math.max(30, Number(data.expires_in) - 30) * 1000 };
    return data.token;
  }
  return null; // the Worker does not need a token
}

/** Headers to add to a Worker call: empty when no token is needed or one could not be had. */
export async function relayHeaders(baseUrl: string): Promise<Record<string, string>> {
  try {
    if (!cached || cached.until < Date.now()) {
      pending ??= fetchToken(baseUrl).finally(() => { pending = null; });
      const token = await pending;
      if (!token) return {};
    }
    return cached ? { "x-riglab-token": cached.token } : {};
  } catch {
    return {}; // the real call will then say what is wrong (for example a 401 message)
  }
}

/** Forget the token (used after a 401, so the next call asks for a fresh one). */
export function forgetRelayToken() {
  cached = null;
}
