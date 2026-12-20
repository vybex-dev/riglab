// Phase 5, step 4: talk to the Worker (which holds the Gemini key).
//
// Photos are shrunk in the browser first (longest side 768 px, JPEG). Re-drawing the picture also
// removes its hidden data (camera, date, GPS location). Only the shrunk copy is sent.
import type { AiAnswer } from "./aiChallenge.ts";
import { forgetRelayToken, relayHeaders } from "./relayToken.ts";

/** Where the Worker lives. Override with VITE_AI_URL when you build. */
export const AI_URL: string = import.meta.env.VITE_AI_URL || "https://riglab-gemini.vybex.workers.dev";

const MAX_SIDE = 768;
const MAX_TEXT = 500;
const CACHE_KEY = "riglab.ai.cache.v1";
const memoryCache = new Map<string, Partial<AiAnswer>>();
let warmed = false;

/** Pre-warm the Cloudflare Worker so the first real request has no cold-start delay. */
export function warmAi() {
  if (warmed) return;
  warmed = true;
  fetch(AI_URL, { method: "GET" }).catch(() => {});
}

function readCache(key: string): Partial<AiAnswer> | null {
  if (memoryCache.has(key)) return memoryCache.get(key)!;
  try {
    const raw = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "{}");
    if (raw && typeof raw === "object" && raw[key]) {
      memoryCache.set(key, raw[key]);
      return raw[key] as Partial<AiAnswer>;
    }
  } catch { /* storage unavailable */ }
  return null;
}

function writeCache(key: string, val: Partial<AiAnswer>) {
  memoryCache.set(key, val);
  try {
    const raw = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "{}");
    const next = raw && typeof raw === "object" ? raw : {};
    next[key] = val;
    const keys = Object.keys(next);
    if (keys.length > 30) delete next[keys[0]];
    sessionStorage.setItem(CACHE_KEY, JSON.stringify(next));
  } catch { /* storage full or unavailable */ }
}

export class AiError extends Error {}

/** Shrink a photo to a small JPEG and return it as base64 (no "data:" prefix). */
export async function shrinkPhoto(file: File): Promise<{ mime: "image/jpeg"; data: string }> {
  if (!file.type.startsWith("image/")) throw new AiError("That file is not a picture.");
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new AiError("This browser cannot open that picture. Try a JPEG or PNG.");
  }
  const k = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * k));
  canvas.height = Math.max(1, Math.round(bitmap.height * k));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob: Blob | null = await new Promise((done) => canvas.toBlob(done, "image/jpeg", 0.8));
  if (!blob) throw new AiError("Could not shrink the picture.");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { mime: "image/jpeg", data: btoa(binary) };
}

/** Ask for a challenge from a sentence and/or a photo. Throws AiError with a message a person can read. */
export async function askAi(text: string, photo: File | null): Promise<Partial<AiAnswer>> {
  const body: Record<string, unknown> = {};
  const t = text.trim().slice(0, MAX_TEXT);
  if (t) body.text = t;
  if (photo) body.image = await shrinkPhoto(photo);
  if (!t && !photo) throw new AiError("Type a sentence or choose a photo first.");

  const cacheKey = !photo && t ? t.toLowerCase().replace(/\s+/g, " ") : null;
  if (cacheKey) {
    const hit = readCache(cacheKey);
    if (hit) return hit;
  }

  let res: Response;
  try {
    res = await fetch(AI_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...(await relayHeaders(AI_URL)) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new AiError("Could not reach the AI service (offline or too slow).");
  }
  if (res.status === 401) {
    forgetRelayToken();
    throw new AiError("The AI service needs a fresh check. Try again.");
  }
  if (res.status === 429) throw new AiError("Too many requests. Wait a minute and try again.");
  if (res.status === 403) throw new AiError("This site is not allowed to use the AI service.");
  if (res.status === 413) throw new AiError("That is too large. Use a smaller picture or a shorter sentence.");
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.challenge) throw new AiError(data?.error || "The AI service could not help.");
  const ans = data.challenge as Partial<AiAnswer>;
  if (cacheKey && ans.ground) writeCache(cacheKey, ans);
  return ans;
}
