import { defineConfig } from "vite";

// The MuJoCo package loads its own .wasm file at runtime. If Vite "pre-bundles" the package,
// it loses track of that file, so we tell Vite to leave it alone.
export default defineConfig({
  optimizeDeps: { exclude: ["@mujoco/mujoco"] },
});
