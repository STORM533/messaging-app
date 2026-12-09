import express, { type RequestHandler } from "express";
import { BackupControl } from "./infrastructure/backup-control.js";
import type { Metrics } from "./infrastructure/metrics.js";
import type { RateLimits } from "./infrastructure/rate-limits.js";
import { handleError } from "./middleware/error-handler.js";
import { requestLogging, type RequestLog } from "./middleware/request-log.js";
import {
  registerChatRoutes,
  type ChatAvailabilityListener,
} from "./modules/conversations/http.js";
import type { ChatStore } from "./modules/conversations/chat-store.js";
import type { AppTokens } from "./modules/auth/tokens.js";
import { registerRoomRoutes } from "./modules/rooms/http.js";
import type { RoomStore } from "./modules/rooms/store.js";
import { registerAuthRoutes, type AuthOptions } from "./modules/auth/http.js";

interface AppOptions {
  auth?: AuthOptions;
  backup?: BackupControl;
  chats?: ChatStore;
  onChatAvailability?: ChatAvailabilityListener;
  rooms?: { store: RoomStore; tokens: AppTokens; origin: string };
  isDraining?: () => boolean;
  limits?: RateLimits;
  metrics?: Metrics;
  isReady: () => Promise<boolean>;
  writeRequestLog: (record: RequestLog) => void;
}

export function createApp({
  auth,
  backup = new BackupControl(),
  chats,
  onChatAvailability,
  rooms,
  isDraining,
  limits,
  metrics,
  isReady,
  writeRequestLog,
}: AppOptions) {
  const app = express();
  app.disable("x-powered-by");

  app.use(requestLogging(writeRequestLog, metrics));

  const live: RequestHandler = (_request, response) => {
    response.status(200).json({ status: "ok" });
  };
  app.get("/health", live);
  app.get("/healthz", live);

  app.get("/internal/backup-status", (request, response) => {
    response.set("Cache-Control", "no-store");
    const peer = request.socket.remoteAddress;
    if (peer !== "127.0.0.1" && peer !== "::1" && peer !== "::ffff:127.0.0.1") {
      response.sendStatus(404);
      return;
    }
    response.json(backup.status());
  });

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
  if (limits)
    app.use(["/auth", "/me", "/chats", "/rooms"], limits.limitHttpByIp);
  app.use(express.json({ inflate: false }));

  if (auth) {
    registerAuthRoutes(app, auth, backup, limits);
    if (chats)
      registerChatRoutes(app, chats, auth.tokens, limits, onChatAvailability);
  }
  if (rooms)
    registerRoomRoutes(app, rooms.store, rooms.tokens, rooms.origin, limits);
  app.use(handleError);
  return app;
}
