import { createHash, randomBytes } from "node:crypto";
import { type Express, type RequestHandler } from "express";
import * as oidc from "openid-client";
import type { RedisClientType } from "redis";

const transactionCookie = "__Host-messaging-oidc";
const transactionLifetime = 5 * 60;
const cookieOptions = {
  path: "/",
  httpOnly: true,
  secure: true,
  sameSite: "lax",
} as const;
const randomToken = /^[A-Za-z0-9_-]{43}$/;
const maxCallbackQueryLength = 8192;

interface Transaction {
  nonce: string;
  verifier: string;
}

interface OidcOptions {
  callback: URL;
  configuration: () => Promise<oidc.Configuration>;
  redis: Pick<RedisClientType, "set" | "getDel">;
  onIdentity: (
    identity: oidc.IDToken,
    response: Parameters<RequestHandler>[1],
  ) => Promise<void>;
}

export function googleConfiguration(clientId: string, clientSecret: string) {
  let configuration: Promise<oidc.Configuration> | undefined;
  return () =>
    (configuration ??= oidc
      .discovery(
        new URL("https://accounts.google.com"),
        clientId,
        {
          id_token_signed_response_alg: "RS256",
          [oidc.clockTolerance]: 0,
        },
        oidc.ClientSecretPost(clientSecret),
        { timeout: 5, execute: [oidc.enableNonRepudiationChecks] },
      )
      .catch((error: unknown) => {
        configuration = undefined;
        throw error;
      }));
}

function keyFor(binding: string, state: string): string {
  const digest = createHash("sha256")
    .update(binding)
    .update(state)
    .digest("hex");
  return `auth:oidc:${digest}`;
}

function readBinding(header: string | undefined): string | undefined {
  const values = header
    ?.split(";")
    .map((cookie) => cookie.trim())
    .filter((cookie) => cookie.startsWith(`${transactionCookie}=`));
  if (values?.length !== 1) return undefined;
  return values[0]?.slice(transactionCookie.length + 1);
}

function parseTransaction(value: string): Transaction | undefined {
  const entry: unknown = JSON.parse(value);
  if (
    entry &&
    typeof entry === "object" &&
    "nonce" in entry &&
    "verifier" in entry &&
    typeof entry.nonce === "string" &&
    randomToken.test(entry.nonce) &&
    typeof entry.verifier === "string" &&
    randomToken.test(entry.verifier)
  ) {
    return { nonce: entry.nonce, verifier: entry.verifier };
  }
  return undefined;
}

export function registerOidcRoutes(
  app: Express,
  { callback, configuration, redis, onIdentity }: OidcOptions,
) {
  const redirectUri = callback.href;
  const callbackPath = "/auth/callback";
  if (
    callback.pathname !== callbackPath ||
    redirectUri !== `${callback.origin}${callbackPath}` ||
    (callback.protocol !== "https:" &&
      (callback.protocol !== "http:" || callback.hostname !== "localhost"))
  ) {
    throw new Error("Invalid OIDC callback URL");
  }

  const protect: RequestHandler = (request, response, next) => {
    response.set("Cache-Control", "no-store");
    response.set("Referrer-Policy", "no-referrer");
    if (request.method !== "GET") {
      response.set("Allow", "GET").sendStatus(405);
      return;
    }
    next();
  };

  app.get("/auth/login", protect, async (_request, response) => {
    try {
      const config = await configuration();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const verifier = oidc.randomPKCECodeVerifier();
      const binding = randomBytes(32).toString("base64url");
      const destination = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri,
        scope: "openid email profile",
        code_challenge_method: "S256",
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        state,
        nonce,
      });
      const issued = await redis.set(
        keyFor(binding, state),
        JSON.stringify({ nonce, verifier }),
        {
          expiration: { type: "EX", value: transactionLifetime },
          condition: "NX",
        },
      );
      if (issued !== "OK") throw new Error("OIDC transaction unavailable");
      response.cookie(transactionCookie, binding, {
        ...cookieOptions,
        maxAge: transactionLifetime * 1000,
      });
      response.status(302).location(destination.href).end();
    } catch {
      response.status(503).json({ status: "auth_unavailable" });
    }
  });

  app.get(callbackPath, protect, async (request, response) => {
    const reject = () => response.status(400).json({ status: "invalid_login" });
    const originalUrl = request.originalUrl;
    const queryIndex = originalUrl.indexOf("?");
    if (
      queryIndex === -1 ||
      originalUrl.slice(0, queryIndex) !== callbackPath ||
      originalUrl.length - queryIndex > maxCallbackQueryLength
    ) {
      reject();
      return;
    }

    // The registered origin supplies the redirect URI even behind a proxy.
    const returned = new URL(redirectUri);
    returned.search = originalUrl.slice(queryIndex);
    const states = returned.searchParams.getAll("state");
    const state = states[0];
    const binding = readBinding(request.headers.cookie);
    if (
      states.length !== 1 ||
      !state ||
      !randomToken.test(state) ||
      !binding ||
      !randomToken.test(binding)
    ) {
      reject();
      return;
    }

    let stored: string | null;
    try {
      stored = await redis.getDel(keyFor(binding, state));
    } catch {
      response.status(503).json({ status: "auth_unavailable" });
      return;
    }
    if (stored === null) {
      reject();
      return;
    }
    response.clearCookie(transactionCookie, cookieOptions);

    let identity: oidc.IDToken | undefined;
    try {
      const transaction = parseTransaction(stored);
      if (transaction) {
        const tokens = await oidc.authorizationCodeGrant(
          await configuration(),
          returned,
          {
            expectedState: state,
            expectedNonce: transaction.nonce,
            pkceCodeVerifier: transaction.verifier,
          },
        );
        identity = tokens.claims();
      }
    } catch {
      // Provider failures may echo authorization parameters or credentials.
    }
    if (!identity) {
      reject();
      return;
    }
    await onIdentity(identity, response);
  });
}
