import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// `bun run dev` proxies /api to a running server. PREFBASE_DEV_API names it (default: the server's default port).
const api = process.env.PREFBASE_DEV_API ?? "http://127.0.0.1:8841";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    // The server's Content-Security-Policy allows no inline script or style, so nothing is inlined.
    assetsInlineLimit: 0,
    sourcemap: false,
  },
  server: {
    // The server's same-origin check compares Origin with Host, so the proxy keeps the browser's Host.
    proxy: { "/api": { target: api, changeOrigin: false } },
  },
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.{ts,tsx}"],
    setupFiles: ["test/setup.ts"],
    // Above test/setup.ts's asyncUtilTimeout (10 s), and room for a test with many keystrokes on a busy machine.
    testTimeout: 30_000,
  },
});
