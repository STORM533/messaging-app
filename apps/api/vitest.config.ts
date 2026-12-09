import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["./tests/setup.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.ts"],
      exclude: ["src/server.ts"],
      thresholds: {
        "src/config/{auth-env,env}.ts": { lines: 80, perFile: true },
        "src/modules/auth/{guests,oidc,sessions,tokens}.ts": {
          lines: 80,
          perFile: true,
        },
        "src/modules/messages/message-input.ts": { lines: 80 },
        "src/modules/conversations/receipts.ts": { lines: 80 },
        "src/modules/rooms/**/*.ts": { lines: 80, perFile: true },
        "src/infrastructure/rate-limits.ts": { lines: 80 },
      },
    },
  },
});
