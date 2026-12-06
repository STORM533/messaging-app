import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { SignJWT } from "jose";
import { googleConfiguration } from "../../src/modules/auth/oidc.js";

const issuer = "https://accounts.google.com";
const clientId = "messaging-e2e";
const keyId = "fixture";
const accounts = {
  alice: { sub: "alice", email: "alice@example.test", name: "Alice Fixture" },
  bob: { sub: "bob", email: "bob@example.test", name: "Bob Fixture" },
} as const;

export function mockGoogle(callback: URL) {
  const clientSecret = randomUUID();
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const grants = new Map<
    string,
    {
      challenge: string;
      nonce: string;
      profile: (typeof accounts)[keyof typeof accounts];
    }
  >();

  const authorize: RequestHandler = (request, response) => {
    const account = request.params.account;
    const profile =
      account === "alice" || account === "bob" ? accounts[account] : undefined;
    const { state, nonce, code_challenge: challenge } = request.query;
    if (
      !profile ||
      typeof state !== "string" ||
      typeof nonce !== "string" ||
      typeof challenge !== "string" ||
      request.query.code_challenge_method !== "S256" ||
      request.query.client_id !== clientId ||
      request.query.redirect_uri !== callback.href
    ) {
      response.sendStatus(400);
      return;
    }
    const code = randomUUID();
    grants.set(code, { nonce, challenge, profile });
    const destination = new URL(callback);
    destination.search = new URLSearchParams({ code, state }).toString();
    response.redirect(destination.href);
  };

  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== issuer) return fetchOriginal(input, options);
    if (url.pathname === "/.well-known/openid-configuration") {
      return Response.json({
        issuer,
        authorization_endpoint: issuer + "/authorize",
        token_endpoint: issuer + "/token",
        jwks_uri: issuer + "/keys",
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/keys") {
      return Response.json({
        keys: [{ ...publicKey.export({ format: "jwk" }), kid: keyId }],
      });
    }
    if (
      url.pathname !== "/token" ||
      !(options?.body instanceof URLSearchParams)
    ) {
      return new Response(null, { status: 404 });
    }
    const form = options.body;
    const code = form.get("code") ?? "";
    const grant = grants.get(code);
    grants.delete(code);
    const challenge = createHash("sha256")
      .update(form.get("code_verifier") ?? "")
      .digest("base64url");
    if (
      !grant ||
      challenge !== grant.challenge ||
      form.get("redirect_uri") !== callback.href ||
      form.get("client_id") !== clientId ||
      form.get("client_secret") !== clientSecret
    ) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    const idToken = await new SignJWT({ ...grant.profile, nonce: grant.nonce })
      .setProtectedHeader({ alg: "RS256", kid: keyId })
      .setIssuer(issuer)
      .setAudience(clientId)
      .setIssuedAt()
      .setExpirationTime("1m")
      .sign(privateKey);
    return Response.json({
      access_token: randomUUID(),
      token_type: "Bearer",
      id_token: idToken,
    });
  };

  return {
    authorize,
    configuration: googleConfiguration(clientId, clientSecret),
  };
}
