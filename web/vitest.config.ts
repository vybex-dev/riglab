import { defineConfig } from "vitest/config";

// Unit tests live in test/. They import the same .ts files the app ships. The slower Node
// behaviour checks in tools/ (ONNX parity, physics, room safety) stay as scripts.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
