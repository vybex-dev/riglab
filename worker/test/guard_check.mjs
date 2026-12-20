// Checks the relay hardening (worker/src/guard.js and its wiring in index.js) with no network.
//   node worker/test/guard_check.mjs
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { issueToken, verifyToken, verifyTurnstile, TOKEN_TTL_S } from "../src/guard.js";

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`  ok   ${name}`);
};
const SITE = "https://site.example";
const base = { ALLOWED_ORIGINS: SITE, GEMINI_API_KEY: "k" };
const secrets = { ...base, TOKEN_SECRET: "s3cret" };
const post = (path, body, headers = {}) =>
  new Request("https://relay.example" + path, { method: "POST", headers: { origin: SITE, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

await test("a fresh token verifies for its own origin only", async () => {
  const { token } = await issueToken(secrets, SITE, 1000);
  assert.equal(await verifyToken(secrets, token, SITE, 1000), true);
  assert.equal(await verifyToken(secrets, token, "https://other.example", 1000), false);
});
await test("an expired, edited or malformed token is refused", async () => {
  const { token } = await issueToken(secrets, SITE, 1000);
  assert.equal(await verifyToken(secrets, token, SITE, 1000 + TOKEN_TTL_S + 1), false);
  const [exp, nonce, mac] = token.split(".");
  assert.equal(await verifyToken(secrets, `${Number(exp) + 99999}.${nonce}.${mac}`, SITE, 1000), false);
  assert.equal(await verifyToken(secrets, `${exp}.${nonce}.${"0".repeat(64)}`, SITE, 1000), false);
  for (const bad of ["", "a.b", null, undefined, 5, "x".repeat(500)]) assert.equal(await verifyToken(secrets, bad, SITE, 1000), false);
  assert.equal(await verifyToken({ ...secrets, TOKEN_SECRET: "other" }, token, SITE, 1000), false);
});
await test("turnstile: only an explicit success passes; errors and junk fail", async () => {
  const env = { TURNSTILE_SECRET: "t" };
  const ok = async () => ({ json: async () => ({ success: true }) });
  const no = async () => ({ json: async () => ({ success: false }) });
  const boom = async () => { throw new Error("offline"); };
  assert.equal(await verifyTurnstile(env, "w", "1.2.3.4", ok), true);
  assert.equal(await verifyTurnstile(env, "w", "1.2.3.4", no), false);
  assert.equal(await verifyTurnstile(env, "w", "1.2.3.4", boom), false);
  assert.equal(await verifyTurnstile(env, "", "1.2.3.4", ok), false);
  assert.equal(await verifyTurnstile(env, 7, "1.2.3.4", ok), false);
});
await test("with no secrets set, behaviour is unchanged and /token says none is needed", async () => {
  const r = await worker.fetch(post("/token", {}), base);
  assert.deepEqual(await r.json(), { token: null, required: false });
  const bad = await worker.fetch(post("/", {}), base);
  assert.equal(bad.status, 400); // reaches the old body checks, not a 401
});
await test("with TOKEN_SECRET set, POST / and /room need a token (401), /token hands one out", async () => {
  assert.equal((await worker.fetch(post("/", { text: "hi" }), secrets)).status, 401);
  assert.equal((await worker.fetch(post("/room", { text: "hi" }), secrets)).status, 401);
  const got = await (await worker.fetch(post("/token", {}), secrets)).json();
  assert.equal(got.required, true);
  const r = await worker.fetch(post("/", {}, { "x-riglab-token": got.token }), secrets);
  assert.equal(r.status, 400); // past the token gate, stopped by the normal "send a sentence" rule
});
await test("a token from one site is useless from another allowed site", async () => {
  const two = { ...secrets, ALLOWED_ORIGINS: `${SITE},https://b.example` };
  const { token } = await (await worker.fetch(post("/token", {}), two)).json();
  const r = await worker.fetch(post("/", {}, { origin: "https://b.example", "x-riglab-token": token }), two);
  assert.equal(r.status, 401);
});
await test("with TURNSTILE_SECRET set, /token refuses a missing or failed check", async () => {
  const env = { ...secrets, TURNSTILE_SECRET: "t" };
  const r = await worker.fetch(post("/token", {}), env);
  assert.equal(r.status, 403);
  assert.equal((await r.json()).code, "turnstile");
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({ success: true }) });
  try {
    const ok = await worker.fetch(post("/token", { turnstile: "widget-token" }), env);
    assert.equal(ok.status, 200);
  } finally {
    globalThis.fetch = realFetch;
  }
});
await test("the origin allow-list still comes first, and preflight allows the token header", async () => {
  const r = await worker.fetch(new Request("https://relay.example/token", { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" }), secrets);
  assert.equal(r.status, 403);
  const pre = await worker.fetch(new Request("https://relay.example/", { method: "OPTIONS", headers: { origin: SITE } }), secrets);
  assert.match(pre.headers.get("access-control-allow-headers"), /x-riglab-token/);
});
console.log(`\nguard_check: PASS (${passed} checks)`);
