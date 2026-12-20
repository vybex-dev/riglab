// Shareable links: one place that turns a challenge or a custom course (plus the policy you were
// running) into a URL, and back.
//
//   ?c=<base64url JSON>      a challenge            (&u=1 = "Push past training" was on)
//   ?course=<base64url JSON> a custom course
//   &p=<policy id>           the policy the Simulator should start with
//   &pa=<id>&pb=<id>         the two policies Compare should start with
//
// This file has no DOM or app imports, so Node can test it (tools/share_check.mjs). Anything
// decoded here is untrusted: callers must still pass it through cleanChallenge / cleanCourse.

/** Browsers and chat apps start cutting links somewhere above this; warn before then. */
export const MAX_SHARE_URL = 8000;
/** Refuse to even try to decode a parameter longer than this (a 12-piece course is ~2.5 kB). */
const MAX_PARAM = 30000;
const POLICY_ID = /^[A-Za-z0-9._-]{1,64}$/;

export type ShareParts = {
  challenge?: unknown;
  course?: unknown;
  unclamped?: boolean;
  policy?: string;
  policies?: readonly [string, string];
};

export type ShareState = {
  kind: "challenge" | "course";
  /** Not yet validated. Pass it to cleanChallenge or cleanCourse. */
  raw: unknown;
  unclamped: boolean;
  policy?: string;
  policies?: [string | undefined, string | undefined];
};

/** JSON to URL-safe base64 (UTF-8 safe, no padding). */
export function encodeJson(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The reverse of encodeJson. Throws on anything that is not valid. */
export function decodeJson(text: string): unknown {
  if (text.length === 0 || text.length > MAX_PARAM) throw new Error("bad length");
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

const goodId = (s: string | null | undefined): string | undefined =>
  s && POLICY_ID.test(s) ? s : undefined;

/** Build "?c=..." or "?course=..." plus the optional policy parameters. */
export function buildQuery(parts: ShareParts): string {
  const out: string[] = [];
  if (parts.course !== undefined && parts.course !== null) out.push(`course=${encodeJson(parts.course)}`);
  else if (parts.challenge !== undefined) {
    out.push(`c=${encodeJson(parts.challenge)}`);
    if (parts.unclamped) out.push("u=1");
  }
  const p = goodId(parts.policy);
  if (p) out.push(`p=${encodeURIComponent(p)}`);
  const [a, b] = parts.policies ?? [];
  if (goodId(a)) out.push(`pa=${encodeURIComponent(a!)}`);
  if (goodId(b)) out.push(`pb=${encodeURIComponent(b!)}`);
  return out.length ? `?${out.join("&")}` : "";
}

/** Read a shared link. Returns null if it carries no challenge or course, or if it is damaged. */
export function parseShare(search: string): ShareState | null {
  const params = new URLSearchParams(search);
  const course = params.get("course");
  const c = params.get("c");
  const policies: [string | undefined, string | undefined] = [goodId(params.get("pa")), goodId(params.get("pb"))];
  const extra = {
    policy: goodId(params.get("p")),
    policies: policies[0] || policies[1] ? policies : undefined,
  };
  try {
    if (course) return { kind: "course", raw: decodeJson(course), unclamped: false, ...extra };
    if (c) return { kind: "challenge", raw: decodeJson(c), unclamped: params.get("u") === "1", ...extra };
  } catch {
    // damaged or hand-edited link
  }
  return null;
}

/** The query for whatever is on screen: the course if one is loaded, otherwise the challenge. */
export function queryFor(s: { course?: unknown; challenge: unknown; unclamped?: boolean; policy?: string }): string {
  return s.course
    ? buildQuery({ course: s.course, policy: s.policy })
    : buildQuery({ challenge: s.challenge, unclamped: s.unclamped, policy: s.policy });
}

/** Copy text to the clipboard. Returns false when the browser refuses (plain http, old browser). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the textarea trick
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:0;left:0;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
