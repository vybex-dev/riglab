import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";

// The MuJoCo and onnxruntime packages load their own .wasm files at runtime. If Vite
// "pre-bundles" a package, it loses track of that file, so we tell Vite to leave them alone.
//
// Every .html file in this folder is a page of the site (index, challenge, ...), so `npm run build`
// puts all of them in dist/. Without this list Vite only builds index.html.
//
// GitHub Pages serves a project site from /<repo name>/, so build it with that base:
//   VITE_BASE=/riglab/ npm run build
const pages = Object.fromEntries(
  readdirSync(__dirname)
    .filter((f) => f.endsWith(".html"))
    .map((f) => [f.replace(/\.html$/, ""), resolve(__dirname, f)]),
);

export default defineConfig({
  base: process.env.VITE_BASE ?? "/",
  optimizeDeps: { exclude: ["@mujoco/mujoco", "onnxruntime-web"] },
  build: { rollupOptions: { input: pages } },
});
