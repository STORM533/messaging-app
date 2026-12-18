import type { Express, Request, RequestHandler, Response } from "express";
import type { Connection } from "mongoose";
import type { Configuration } from "openid-client";
import type { RedisClientType } from "redis";
import { z } from "zod";
import type { BackupControl } from "../../infrastructure/backup-control.js";
import {
  replyToLimit,
  type RateLimits,
} from "../../infrastructure/rate-limits.js";
import { authCookieOptions, readCookie } from "./cookies.js";
import { registerOidcRoutes } from "./oidc.js";
import { createSessions } from "./sessions.js";
import { readUserBearer, type AppTokens } from "./tokens.js";
import {
  createGoogleUsers,
  displayNameInput,
  InvalidGoogleIdentity,
} from "./users.js";

const profileInput = z.strictObject({ displayName: displayNameInput });
const refreshCookie = "__Host-messaging-refresh";

export interface AuthOptions {
  callback: URL;
  configuration: () => Promise<Configuration>;
  tokens: AppTokens;
  mongo: Connection;
  redis: Pick<RedisClientType, "set" | "getDel">;
}

function setRefreshCookie(response: Response, token: string, expiresAt: Date) {
  response.cookie(refreshCookie, token, {
    ...authCookieOptions,
    sameSite: "strict",
    expires: expiresAt,
  });
}

const noStore: RequestHandler = (_request, response, next) => {
  response.set("Cache-Control", "no-store");
  next();
};

function unauthorized(response: Response) {
  response.status(401).json({ status: "unauthorized" });
}

export function registerAuthRoutes(
  app: Express,
  options: AuthOptions,
  backup: BackupControl,
  limits?: RateLimits,
) {
  const trustedOrigin = options.callback.origin;
  const tokens = options.tokens;
  const sessions = createSessions(options.mongo, tokens);
  const users = createGoogleUsers(options.mongo);
  const updateDisplayName = backup.guard(users.updateDisplayName);

  const requireOrigin: RequestHandler = (request, response, next) => {
    if (request.get("Origin") !== trustedOrigin) {
      response.status(403).json({ status: "untrusted_origin" });
      return;
    }
    next();
  };

  registerOidcRoutes(app, {
    backup,
    callback: options.callback,
    configuration: options.configuration,
    redis: options.redis,
    onIdentity: async (identity, response) => {
      try {
        const user = await users.upsert(identity);
        response.locals.userId = user.id;
        const session = await sessions.begin(user.id, {
          userAgent: response.req.get("User-Agent") ?? "",
        });
        setRefreshCookie(response, session.refreshToken, session.expiresAt);

        if (response.req.accepts(["json", "html"]) === "html") {
          response.redirect(303, "/");
          return;
        }
        response.json({ accessToken: session.accessToken });
      } catch (error) {
        if (!(error instanceof InvalidGoogleIdentity)) throw error;
        response.status(400).json({ status: "invalid_login" });
      }
    },
  });

  app.post(
    "/auth/refresh",
    noStore,
    requireOrigin,
    async (request, response) => {
      const current = readCookie(request.headers.cookie, refreshCookie);
      const identity = current ? await tokens.readRefresh(current) : undefined;
      if (identity) response.locals.userId = identity.userId;
      const rejection =
        identity && (await limits?.check(["user", identity.userId]));
      if (rejection) {
        replyToLimit(response, rejection);
        return;
      }
      const session = current ? await sessions.refresh(current) : undefined;
      if (!session) {
        unauthorized(response);
        return;
      }
      setRefreshCookie(response, session.refreshToken, session.expiresAt);
      response.json({ accessToken: session.accessToken });
    },
  );

  async function authenticatedUser(request: Request, response: Response) {
    const user = await readUserBearer(tokens, request.get("Authorization"));
    if (!user) {
      unauthorized(response);
      return;
    }
    response.locals.userId = user.userId;
    const rejection = await limits?.check(["user", user.userId]);
    if (rejection) {
      replyToLimit(response, rejection);
      return;
    }
    return user;
  }

  app.post(
    "/auth/logout",
    noStore,
    requireOrigin,
    async (request, response) => {
      const user = await authenticatedUser(request, response);
      if (!user) return;
      await sessions.logout(user.userId, user.familyId);
      const cookie = readCookie(request.headers.cookie, refreshCookie);
      const current = cookie ? await tokens.readRefresh(cookie) : undefined;
      // A stale tab must not clear a newer login's shared refresh cookie.
      if (!current || current.familyId === user.familyId)
        response.clearCookie(refreshCookie, {
          ...authCookieOptions,
          sameSite: "strict",
        });
      response.sendStatus(204);
    },
  );

  app.get("/me", noStore, async (request, response) => {
    const user = await authenticatedUser(request, response);
    if (!user) return;
    const profile = await users.findById(user.userId);
    if (!profile) return unauthorized(response);
    response.json(profile);
  });

  app.patch("/me", noStore, requireOrigin, async (request, response) => {
    const user = await authenticatedUser(request, response);
    if (!user) return;
    const input = profileInput.safeParse(request.body);
    if (!input.success) {
      response.status(400).json({ status: "invalid_request" });
      return;
    }
    const profile = await updateDisplayName(
      user.userId,
      input.data.displayName,
    );
    if (!profile) return unauthorized(response);
    response.json(profile);
  });
}
