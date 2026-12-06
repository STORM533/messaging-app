import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import express, {
  type ErrorRequestHandler,
  type RequestHandler,
} from "express";
import type { Metrics } from "./infrastructure/metrics.js";
import { replyToLimit, type RateLimits } from "./infrastructure/rate-limits.js";
import { registerChatRoutes } from "./modules/conversations/http.js";
import type { ChatStore } from "./modules/conversations/chat-store.js";
import type { AppTokens } from "./modules/auth/tokens.js";
import { registerRoomRoutes } from "./modules/rooms/http.js";
import type { RoomStore } from "./modules/rooms/store.js";
import { registerAuthRoutes, type AuthOptions } from "./modules/auth/http.js";

interface RequestLog {
  event: "http_request";
  requestId: string;
  method: string;
  route: string;
  status: number;
  durationMs: number;
}

interface AppOptions {
  auth?: AuthOptions;
  chats?: ChatStore;
  rooms?: { store: RoomStore; tokens: AppTokens; origin: string };
  isDraining?: () => boolean;
  limits?: RateLimits;
  metrics?: Metrics;
  isReady: () => Promise<boolean>;
  writeRequestLog: (record: RequestLog) => void;
}

const handleError: ErrorRequestHandler = (
  error: unknown,
  _request,
  response,
  next,
) => {
  if (response.headersSent) {
    next(new Error("HTTP response failed"));
    return;
  }
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? error.status
      : undefined;
  if (status === 400 || status === 413 || status === 415) {
    response.status(status).json({ status: "invalid_request" });
    return;
  }
  response.status(500).json({ status: "error" });
};

export function createApp({
  auth,
  chats,
  rooms,
  isDraining,
  limits,
  metrics,
  isReady,
  writeRequestLog,
}: AppOptions) {
  const app = express();
  app.disable("x-powered-by");

  app.use((request, response, next) => {
    const requestId = randomUUID();
    const started = performance.now();
    response.setHeader("X-Request-Id", requestId);
    response.once("finish", () => {
      const path: unknown = request.route?.path;
      const route = typeof path === "string" ? path : "unmatched";
      const durationMs = performance.now() - started;
      metrics?.observeHttp(
        request.method,
        route,
        response.statusCode,
        durationMs / 1000,
      );
      writeRequestLog({
        event: "http_request",
        requestId,
        method: request.method,
        route,
        status: response.statusCode,
        durationMs: Math.round(durationMs),
      });
    });
    next();
  });

  const live: RequestHandler = (_request, response) => {
    response.status(200).json({ status: "ok" });
  };
  app.get("/health", live);
  app.get("/healthz", live);

  if (metrics) {
    app.get("/metrics", async (_request, response) => {
      response.set("Cache-Control", "no-store");
      response.type(metrics.contentType).send(await metrics.render());
    });
  }

  app.get("/readyz", async (_request, response) => {
    if (!isDraining?.() && (await isReady())) {
      response.status(200).json({ status: "ready" });
      return;
    }
    response.status(503).json({ status: "not_ready" });
  });

  app.use((_request, response, next) => {
    if (isDraining?.()) {
      response.setHeader("Connection", "close");
      response.status(503).json({ status: "unavailable" });
      return;
    }
    next();
  });
  if (limits) {
    app.use(
      ["/auth", "/me", "/chats", "/rooms"],
      async (request, response, next) => {
        const rejection = await limits.check(
          limits.ip(request.socket.remoteAddress, request.get("X-Real-IP")),
        );
        if (rejection) replyToLimit(response, rejection);
        else next();
      },
    );
  }
  app.use(express.json({ inflate: false }));

  if (auth) {
    registerAuthRoutes(app, auth, limits);
    if (chats) registerChatRoutes(app, chats, auth.tokens, limits);
  }
  if (rooms)
    registerRoomRoutes(app, rooms.store, rooms.tokens, rooms.origin, limits);
  app.use(handleError);
  return app;
}
