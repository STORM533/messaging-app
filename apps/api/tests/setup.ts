import { afterEach, vi } from "vitest";

if (process.env.CI) {
  const services = [
    "TEST_AUTH_MONGODB_URI",
    "TEST_CHAT_MONGODB_URI",
    "TEST_OIDC_REDIS_URL",
  ];
  const missing = services.filter((name) => !process.env[name]);
  if (missing.length)
    throw new Error("CI integration tests require " + missing.join(", "));
}

afterEach(() => {
  vi.restoreAllMocks();
});
