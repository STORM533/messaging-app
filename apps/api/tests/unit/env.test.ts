import { describe, expect, it } from "vitest";
import { loadAuthEnv } from "../../src/config/auth-env.js";
import { loadEnv } from "../../src/config/env.js";

const local = {
  MONGODB_URI: "mongodb://127.0.0.1:27017/messaging_app",
  REDIS_URL: "redis://127.0.0.1:6379/0",
};

describe("loadEnv", () => {
  it("loads local defaults and ignores unrelated process environment", () => {
    expect(loadEnv({ ...local, EXTRA: "ignored" })).toEqual({
      ...local,
      NODE_ENV: "development",
      PORT: 3000,
      ROOM_TTL_SECONDS: 1800,
      TRUST_PROXY_IP: false,
      RATE_LIMIT_WINDOW_SECONDS: 60,
      RATE_LIMIT_BLOCK_SECONDS: 90,
      RATE_LIMIT_IP_POINTS: 480,
      RATE_LIMIT_USER_POINTS: 180,
      RATE_LIMIT_SOCKET_POINTS: 120,
      RATE_LIMIT_GUEST_POINTS: 120,
      RATE_LIMIT_ROOM_CODE_POINTS: 40,
    });
    expect(
      loadEnv({ ...local, NODE_ENV: "production", PORT: "8080" }).PORT,
    ).toBe(8080);
  });

  it.each(["", "0", "65536", "3.5", " 3000", "1e3"])(
    "rejects invalid port %j",
    (PORT) => {
      expect(() => loadEnv({ ...local, PORT })).toThrow(
        "Invalid API environment: PORT",
      );
    },
  );

  it("accepts a Mongo seed list and a TLS Redis URL", () => {
    const remote = {
      MONGODB_URI: "mongodb://a:27017,b:27017/messaging_app?replicaSet=rs0",
      REDIS_URL: "rediss://cache.example.test:6380/1",
    };
    expect(loadEnv(remote)).toMatchObject(remote);
  });

  it("reports missing and invalid settings using field names only", () => {
    expect(() =>
      loadEnv({
        NODE_ENV: "unknown",
        MONGODB_URI: "https://fixture:private-marker@example.test",
        REDIS_URL: "redis://localhost/not-a-db",
      }),
    ).toThrow(/^Invalid API environment: NODE_ENV, MONGODB_URI, REDIS_URL$/);
    expect(() => loadEnv({})).toThrow(
      /^Invalid API environment: MONGODB_URI, REDIS_URL$/,
    );
  });
});

it("defaults to health-only and requires auth settings to agree", () => {
  const key = Buffer.alloc(32).toString("base64url");
  const origin = "http://localhost:8080";
  const google = {
    APP_JWT_KEY: key,
    GOOGLE_CLIENT_ID: "fixture-client",
    GOOGLE_CLIENT_SECRET: "fixture-secret",
    GOOGLE_CALLBACK_URL: origin + "/auth/callback",
  };
  expect(loadAuthEnv({})).toBeUndefined();
  expect(loadAuthEnv({ APP_ORIGIN: origin, APP_JWT_KEY: key })).toMatchObject({
    origin,
  });
  expect(loadAuthEnv(google)).toMatchObject({ origin });
  expect(() =>
    loadAuthEnv({ ...google, APP_ORIGIN: "https://other.example.test" }),
  ).toThrow("Invalid auth environment: APP_ORIGIN");
  expect(() => loadAuthEnv({ ...google, GOOGLE_CLIENT_SECRET: "" })).toThrow(
    "Invalid auth environment: GOOGLE_CLIENT_SECRET",
  );
  expect(() => loadAuthEnv({ ...google, APP_JWT_KEY: "invalid" })).toThrow(
    "Invalid auth environment: APP_JWT_KEY",
  );
});
