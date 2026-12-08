import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import mongoose, { type Connection } from "mongoose";
import { createClient, type RedisClientType } from "redis";
import request from "supertest";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { createGuestSessions } from "../../src/modules/auth/guests.js";
import { createAppTokens } from "../../src/modules/auth/tokens.js";
import {
  googleConfiguration,
  registerOidcRoutes,
} from "../../src/modules/auth/oidc.js";

const origin = "http://localhost:8080";
const callback = new URL("/auth/callback", origin);
const issuer = "https://accounts.google.com";
const clientId = "fixture-client";
const clientSecret = "fixture-secret";
const keyId = "fixture-signing-key";
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const idTokenHeader = Buffer.from(
  JSON.stringify({ alg: "RS256", kid: keyId }),
).toString("base64url");

let redis: RedisClientType | undefined;
const redisUrl = process.env.TEST_OIDC_REDIS_URL;
const mongoUrl = process.env.TEST_AUTH_MONGODB_URI;
const signingKey = new Uint8Array(32).fill(12);
const keys = new Set<string>();

beforeAll(async () => {
  if (redisUrl) {
    redis = createClient({
      url: redisUrl,
      socket: { connectTimeout: 1000, reconnectStrategy: false },
    });
    await redis.connect();
  }
});

afterEach(async () => {
  vi.unstubAllGlobals();
  if (redis && keys.size) await redis.del([...keys]);
  keys.clear();
});

afterAll(async () => {
  if (redis?.isOpen) await redis.close();
});

function fixture(mongo?: Connection) {
  const transactions = new Map<string, string>();
  const set = vi.fn(async (...args: Parameters<RedisClientType["set"]>) => {
    const [key, value] = args;
    keys.add(String(key));
    if (redis) return redis.set(...args);
    transactions.set(String(key), String(value));
    return "OK" as const;
  });
  const getDel = async (key: Parameters<RedisClientType["getDel"]>[0]) => {
    if (redis) return redis.getDel(key);
    const value = transactions.get(String(key));
    transactions.delete(String(key));
    return value ?? null;
  };

  interface Grant {
    challenge: string | null;
    claims: Record<string, string | number | null>;
    validSignature: boolean;
  }
  const grants = new Map<string, Grant>();
  const exchange = vi.fn((form: URLSearchParams) => {
    const code = form.get("code") ?? "";
    const grant = grants.get(code);
    grants.delete(code);
    const verifier = form.get("code_verifier") ?? "";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (
      !grant ||
      form.get("redirect_uri") !== callback.href ||
      form.get("client_id") !== clientId ||
      form.get("client_secret") !== clientSecret ||
      challenge !== grant.challenge
    ) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    const payload = Buffer.from(JSON.stringify(grant.claims)).toString(
      "base64url",
    );
    const body = `${idTokenHeader}.${payload}`;
    const signature = grant.validSignature
      ? sign("sha256", Buffer.from(body), privateKey).toString("base64url")
      : Buffer.alloc(256).toString("base64url");
    return Response.json({
      access_token: "fixture-provider-access",
      token_type: "Bearer",
      id_token: `${body}.${signature}`,
    });
  });

  const provider = vi.fn((url: string, options: RequestInit) => {
    switch (String(url)) {
      case `${issuer}/.well-known/openid-configuration`:
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
          code_challenge_methods_supported: ["S256"],
        });
      case `${issuer}/keys`:
        return Response.json({
          keys: [{ ...publicKey.export({ format: "jwk" }), kid: keyId }],
        });
      case `${issuer}/token`:
        if (!(options.body instanceof URLSearchParams)) {
          throw new Error("Expected a token exchange form");
        }
        return exchange(options.body);
      default:
        throw new Error("Unexpected fixture request");
    }
  });
  vi.stubGlobal("fetch", provider);

  const logs: unknown[] = [];
  const configuration = googleConfiguration(clientId, clientSecret);
  const store = { set, getDel };
  const app = createApp({
    ...(mongo && {
      auth: {
        mongo,
        redis: store,
        callback,
        configuration,
        tokens: createAppTokens(origin, signingKey),
      },
    }),
    isReady: async () => true,
    writeRequestLog: (entry) => logs.push(entry),
  });
  const onIdentity = vi.fn(
    async (identity: { sub: string }, response: import("express").Response) => {
      response.json({ subject: identity.sub });
    },
  );
  if (!mongo) {
    registerOidcRoutes(app, {
      callback,
      configuration,
      redis: store,
      onIdentity,
    });
  }
  const client = request(app);

  async function login() {
    const response = await client.get("/auth/login").expect(302);
    const location = response.get("Location");
    const cookie = response.get("Set-Cookie")?.[0];
    if (!location || !cookie)
      throw new Error("Expected login redirect and cookie");
    return { destination: new URL(location), cookie };
  }

  function authorize(
    destination: URL,
    claims: Grant["claims"] = {},
    validSignature = true,
  ) {
    const code = randomUUID();
    const state = destination.searchParams.get("state") ?? "";
    const issued = Math.floor(Date.now() / 1000);
    grants.set(code, {
      challenge: destination.searchParams.get("code_challenge"),
      claims: {
        iss: issuer,
        aud: clientId,
        nonce: destination.searchParams.get("nonce"),
        iat: issued,
        exp: issued + 60,
        sub: "fixture-user",
        email: "fixture@example.test",
        name: "Fixture User",
        ...claims,
      },
      validSignature,
    });
    return `/auth/callback?${new URLSearchParams({ code, state })}`;
  }

  async function expire() {
    if (redis && keys.size) {
      const [key] = keys;
      if (!key) throw new Error("Expected a Redis transaction");
      expect(await redis.ttl(key)).toBeGreaterThan(0);
      expect(await redis.ttl(key)).toBeLessThanOrEqual(300);
      await redis.pExpire(key, 0);
    } else {
      transactions.clear();
    }
  }

  return { client, login, authorize, expire, exchange, set, onIdentity, logs };
}

it("issues a bounded S256 transaction and consumes it once under concurrent callbacks", async () => {
  const { client, login, authorize, exchange, set, onIdentity, logs } =
    fixture();
  const { cookie, destination } = await login();
  expect(destination.origin).toBe(issuer);
  expect(destination.searchParams.get("redirect_uri")).toBe(callback.href);
  expect(destination.searchParams.get("code_challenge_method")).toBe("S256");
  expect(destination.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
  expect(cookie).toMatch(
    /Max-Age=300; Path=\/;.*HttpOnly; Secure; SameSite=Lax/,
  );
  expect(set.mock.calls[0]?.[2]).toEqual({
    expiration: { type: "EX", value: 300 },
    condition: "NX",
  });

  const path = authorize(destination);
  const responses = await Promise.all([
    client.get(path).set("Cookie", cookie.split(";")[0] ?? ""),
    client.get(path).set("Cookie", cookie.split(";")[0] ?? ""),
  ]);
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 400]);
  expect(exchange).toHaveBeenCalledTimes(1);
  expect(onIdentity).toHaveBeenCalledTimes(1);
  const accepted = responses.find(({ status }) => status === 200);
  expect(accepted?.get("Set-Cookie")?.[0]).toContain(
    "Expires=Thu, 01 Jan 1970",
  );
  expect(accepted?.get("Cache-Control")).toBe("no-store");
  const log = JSON.stringify(logs);
  for (const secret of [
    new URLSearchParams(path.split("?")[1]).get("code"),
    destination.searchParams.get("state"),
    destination.searchParams.get("nonce"),
    exchange.mock.calls[0]?.[0].get("code_verifier"),
    cookie.split(";")[0],
    clientSecret,
  ]) {
    expect(secret).toBeTruthy();
    expect(log).not.toContain(secret);
  }
});

it("rejects missing, mismatched, ambiguous or expired state before exchange", async () => {
  const { client, login, authorize, expire, exchange } = fixture();
  const { cookie, destination } = await login();
  const binding = cookie.split(";")[0] ?? "";
  const path = authorize(destination);
  const cases = [
    [path, ""],
    ["/auth/callback?code=fixture", binding],
    ["/auth/callback?code=fixture&state=" + "a".repeat(43), binding],
    [path + "&state=other", binding],
    [path.replace("/auth/callback", "/AUTH/callback"), binding],
  ] as const;
  for (const [url, presented] of cases) {
    await client
      .get(url)
      .set("Cookie", presented)
      .expect(400, { status: "invalid_login" });
  }
  await expire();
  await client.get(path).set("Cookie", binding).expect(400);
  expect(exchange).not.toHaveBeenCalled();
});

it("rejects a signed token with invalid claims and a token with an invalid signature", async () => {
  const { client, login, authorize, exchange, onIdentity } = fixture();
  const cases = [
    { claims: { nonce: "wrong" }, signature: true },
    { claims: { iss: "https://example.test" }, signature: true },
    { claims: { aud: "wrong" }, signature: true },
    { claims: { exp: Math.floor(Date.now() / 1000) - 1 }, signature: true },
    { claims: {}, signature: false },
  ];
  for (const { claims, signature } of cases) {
    const { cookie, destination } = await login();
    await client
      .get(authorize(destination, claims, signature))
      .set("Cookie", cookie.split(";")[0] ?? "")
      .expect(400, { status: "invalid_login" });
  }
  expect(exchange).toHaveBeenCalledTimes(cases.length);
  expect(onIdentity).not.toHaveBeenCalled();
});

it("returns a generic unavailable status when the transaction write fails", async () => {
  const { client, set } = fixture();
  set.mockRejectedValueOnce(new Error("fixture connection details"));
  const response = await client
    .get("/auth/login")
    .expect(503, { status: "auth_unavailable" });
  expect(response.get("Set-Cookie")).toBeUndefined();
});

it.runIf(Boolean(redisUrl && mongoUrl))(
  "persists login and enforces refresh, logout, origin, and guest boundaries",
  async () => {
    if (!mongoUrl || !redis)
      throw new Error("Expected disposable auth services");
    const mongo = await mongoose
      .createConnection(mongoUrl, {
        dbName: "m1_auth_" + randomUUID().replaceAll("-", ""),
        serverSelectionTimeoutMS: 3000,
      })
      .asPromise();
    try {
      const { client, login, authorize, logs } = fixture(mongo);
      async function signIn(name = "Fixture User") {
        const { cookie, destination } = await login();
        const response = await client
          .get(authorize(destination, { name }))
          .set("Cookie", cookie.split(";")[0] ?? "")
          .expect(200);
        const body: unknown = response.body;
        const accessToken =
          body && typeof body === "object" && "accessToken" in body
            ? body.accessToken
            : undefined;
        const refreshCookie = response
          .get("Set-Cookie")
          ?.find((value) => value.startsWith("__Host-messaging-refresh="));
        if (typeof accessToken !== "string" || !refreshCookie) {
          throw new Error("Expected an app session");
        }
        expect(refreshCookie).toContain("HttpOnly; Secure; SameSite=Strict");
        return {
          authorization: "Bearer " + accessToken,
          refreshCookie: refreshCookie.split(";")[0] ?? "",
        };
      }

      const session = await signIn();
      const identity = await createAppTokens(origin, signingKey).readAccess(
        session.authorization.slice("Bearer ".length),
      );
      if (!identity) throw new Error("Expected a verified account");
      const profile = await client
        .get("/me")
        .set("Authorization", session.authorization)
        .expect(200);
      expect(profile.body).toMatchObject({
        id: identity.userId,
        displayName: "Fixture User",
      });
      const rename = () =>
        client.patch("/me").set("Authorization", session.authorization);
      await rename()
        .set("Origin", "http://untrusted.example.test")
        .send({ displayName: "Alias" })
        .expect(403);
      for (const displayName of [" ", "a".repeat(201), "trailing\n"]) {
        await rename()
          .set("Origin", origin)
          .send({ displayName })
          .expect(400, { status: "invalid_request" });
      }
      const renamed = await rename()
        .set("Origin", origin)
        .send({ displayName: "  My Name  " })
        .expect(200);
      expect(renamed.get("Cache-Control")).toBe("no-store");
      expect(renamed.body).toEqual({ ...profile.body, displayName: "My Name" });
      expect(logs).toContainEqual(
        expect.objectContaining({
          event: "http_request",
          requestId: profile.get("X-Request-Id"),
          route: "/me",
          userId: identity.userId,
        }),
      );
      expect(JSON.stringify(logs)).not.toContain(session.authorization);
      expect(JSON.stringify(logs)).not.toContain(session.refreshCookie);
      await client
        .post("/auth/refresh")
        .set("Origin", "http://untrusted.example.test")
        .set("Cookie", session.refreshCookie)
        .expect(403);

      const refresh = () =>
        client
          .post("/auth/refresh")
          .set("Origin", origin)
          .set("Cookie", session.refreshCookie);
      const attempts = await Promise.all([refresh(), refresh()]);
      expect(attempts.map(({ status }) => status).sort()).toEqual([200, 401]);
      const rotatedCookie = attempts
        .find(({ status }) => status === 200)
        ?.get("Set-Cookie")?.[0]
        ?.split(";")[0];
      if (!rotatedCookie) throw new Error("Expected rotated cookie");
      await client
        .post("/auth/refresh")
        .set("Origin", origin)
        .set("Cookie", rotatedCookie)
        .expect(401);
      await client
        .get("/me")
        .set("Authorization", session.authorization)
        .expect(200);

      const logout = await signIn("Updated Google Name");
      const returning = await client
        .get("/me")
        .set("Authorization", logout.authorization)
        .expect(200);
      expect(returning.body).toMatchObject({
        id: identity.userId,
        displayName: "My Name",
      });
      expect(
        await mongo.collection("users").findOne({ subject: "fixture-user" }),
      ).toMatchObject({
        displayName: "Updated Google Name",
        customDisplayName: "My Name",
      });
      await client
        .post("/auth/logout")
        .set("Origin", origin)
        .set("Authorization", logout.authorization)
        .expect(204);
      await client
        .post("/auth/refresh")
        .set("Origin", origin)
        .set("Cookie", logout.refreshCookie)
        .expect(401);

      const guests = createGuestSessions(
        redis,
        createAppTokens(origin, signingKey),
      );
      const guest = await guests.issue(
        "ABCDEFG2",
        new Date(Date.now() + 60000),
      );
      try {
        await expect(guests.read(guest.token, guest.roomCode)).resolves.toEqual(
          {
            guestId: guest.guestId,
            roomCode: guest.roomCode,
          },
        );
        await expect(
          guests.read(guest.token, "ABCDEFG3"),
        ).resolves.toBeUndefined();
        await client
          .get("/me")
          .set("Authorization", "Bearer " + guest.token)
          .expect(401);
        await client
          .patch("/me")
          .set("Origin", origin)
          .set("Authorization", "Bearer " + guest.token)
          .send({ displayName: "Guest Edit" })
          .expect(401);
        expect(await mongo.collection("users").countDocuments()).toBe(1);
      } finally {
        await guests.revoke(guest);
      }
      await expect(
        guests.read(guest.token, guest.roomCode),
      ).resolves.toBeUndefined();
    } finally {
      await mongo.dropDatabase();
      await mongo.destroy();
    }
  },
);
