import { defineConfig } from "@playwright/test";

const port = process.env.PLAYWRIGHT_PORT ?? "18085";
if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
  throw new Error("PLAYWRIGHT_PORT must be a valid TCP port");
}
const baseURL = `http://localhost:${port}`;

export default defineConfig({
  testDir: "./apps/api/tests/e2e",
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  use: { baseURL, browserName: "chromium" },
  webServer: {
    command: "node --import tsx apps/api/tests/e2e/server.ts",
    url: baseURL + "/readyz",
    timeout: 30_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
