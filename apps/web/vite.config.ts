import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const api = process.env.MESSAGING_API_TARGET ?? "http://127.0.0.1:3000";
const proxy = {
  "/auth/": api,
  "/me": api,
  "/chats": api,
  "/rooms": api,
  "/socket.io/": { target: api, ws: true },
};

export default defineConfig({
  plugins: [react()],
  server: { proxy },
  preview: { proxy },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: "./src/test/setup.ts",
    include: ["src/test/**/*.test.{ts,tsx}"],
    css: true,
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/test/**"],
    },
  },
});
