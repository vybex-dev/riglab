// Shared asset cache across Simulator, Compare, and Auto agent routes.
// Moving between tools reuses the already-fetched body XML, policy spec, manifest,
// and .onnx policy bytes instead of paying a cold start.
// Heavy runtimes (MuJoCo WASM, ONNX Runtime Web, Three.js) run inside simWorker.ts.
import { loadBinary, markPartCached } from "./boot.ts";
import type { PolicySpec } from "./policyRunner.ts";

export type PolicyVersion = {
  id: string;
  label: string;
  file: string;
  card?: string;
};

export type PolicyManifest = {
  default: string;
  versions: PolicyVersion[];
};

export type BaseAssets = {
  baseXml: string;
  spec: PolicySpec;
  manifest: PolicyManifest;
};

let assetsPromise: Promise<BaseAssets> | null = null;
const policyCache = new Map<string, Promise<Uint8Array>>();
let workerWarmed = false;

export function markRuntimeWarm() {
  workerWarmed = true;
}

export function isRuntimeWarm(): boolean {
  return workerWarmed && assetsPromise !== null && policyCache.size > 0;
}

/** Fetch body XML, policy_spec.json, and policies.json once and share across tool routes. */
export function getBaseAssets(): Promise<BaseAssets> {
  if (assetsPromise) return assetsPromise;
  const base = import.meta.env.BASE_URL;
  assetsPromise = Promise.all([
    fetch(base + "models/riglab.xml").then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status} for riglab.xml`);
      return r.text();
    }),
    fetch(base + "models/policy_spec.json").then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status} for policy_spec.json`);
      return r.json() as Promise<PolicySpec>;
    }),
    fetch(base + "models/policies.json").then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status} for policies.json`);
      return r.json() as Promise<PolicyManifest>;
    }),
  ])
    .then(([baseXml, spec, manifest]) => ({ baseXml, spec, manifest }))
    .catch((err) => {
      assetsPromise = null;
      throw err;
    });
  return assetsPromise;
}

/** Download and cache a bundled .onnx policy file by filename. */
export function getPolicyBytes(file: string): Promise<Uint8Array> {
  const existing = policyCache.get(file);
  if (existing) {
    markPartCached("policy");
    return existing;
  }
  const base = import.meta.env.BASE_URL;
  const p = loadBinary("policy", base + "models/policies/" + file).catch((err) => {
    policyCache.delete(file);
    throw err;
  });
  policyCache.set(file, p);
  return p;
}
