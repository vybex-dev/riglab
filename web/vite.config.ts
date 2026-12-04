import { defineConfig } from "vite";

// The MuJoCo and onnxruntime packages load their own .wasm files at runtime. If Vite
// "pre-bundles" a package, it loses track of that file, so we tell Vite to leave them alone.
export default defineConfig({
  optimizeDeps: { exclude: ["@mujoco/mujoco", "onnxruntime-web"] },
});
