import { resolve } from "node:path";
import { defineConfig } from "vite";

// The MuJoCo and onnxruntime packages load their own .wasm files at runtime. If Vite
// "pre-bundles" a package, it loses track of that file, so we tell Vite to leave them alone.
//
// Single-entry app shell: Vite builds index.html and splits each route (landing,
// challenge, compare, agent) into its own lazy chunk so the landing page never
// downloads Three.js, MuJoCo WASM, or ONNX Runtime Web.
//
// GitHub Pages serves a project site from /<repo name>/, so build it with that base:
//   VITE_BASE=/riglab/ npm run build
const crossOriginIsolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "credentialless",
};

export default defineConfig({
  base: process.env.VITE_BASE ?? "/",
  optimizeDeps: { exclude: ["@mujoco/mujoco", "onnxruntime-web"] },
  worker: {
    format: "es",
  },
  server: {
    headers: crossOriginIsolationHeaders,
  },
  preview: {
    headers: crossOriginIsolationHeaders,
  },
  build: {
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, "index.html"),
      },
    },
  },
});
