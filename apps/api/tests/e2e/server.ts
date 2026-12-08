import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import express from "express";
import { createApp } from "../../src/app.js";
import { loadEnv } from "../../src/config/env.js";
import { startDatastores } from "../../src/infrastructure/datastores.js";
import { createRateLimits } from "../../src/infrastructure/rate-limits.js";
import { createRealtimeFanout } from "../../src/infrastructure/websocket/fanout.js";
import { createRealtimeServer } from "../../src/infrastructure/websocket/server.js";
import { createAppTokens } from "../../src/modules/auth/tokens.js";
import { createChatStore } from "../../src/modules/conversations/chat-store.js";
import {
  attachChatSocket,
  notifyChatAvailability,
} from "../../src/modules/conversations/socket.js";
import { attachRoomSocket } from "../../src/modules/rooms/socket.js";
import { createRoomStore } from "../../src/modules/rooms/store.js";
import { mockGoogle } from "./google.js";

const mongoUri = process.env.TEST_CHAT_MONGODB_URI;
const redisUrl = process.env.TEST_OIDC_REDIS_URL;
if (!mongoUri || !redisUrl) {
  throw new Error(
    "Set TEST_CHAT_MONGODB_URI and TEST_OIDC_REDIS_URL for disposable test services",
  );
}

const database = new URL(mongoUri);
database.pathname = "/browser_" + randomUUID().replaceAll("-", "");
const env = loadEnv({
  NODE_ENV: "test",
  PORT: process.env.PLAYWRIGHT_PORT ?? "18085",
  MONGODB_URI: database.href,
  REDIS_URL: redisUrl,
});
const origin = `http://localhost:${env.PORT}`;
const callback = new URL("/auth/callback", origin);
const provider = mockGoogle(callback);
const stores = startDatastores(env.MONGODB_URI, env.REDIS_URL);
const { mongo, redis } = stores;
const fanout = createRealtimeFanout(redis);
const limits = createRateLimits(redis, env);
const tokens = createAppTokens(origin, randomBytes(32));
const chats = createChatStore(mongo);
const rooms = createRoomStore(redis, tokens, 10_000);
const app = createApp({
  isReady: async () => fanout.isReady() && (await stores.isReady()),
  writeRequestLog: () => {},
  auth: {
    callback,
    configuration: provider.configuration,
    tokens,
    mongo,
    redis,
  },
  rooms: { origin, store: rooms, tokens },
  chats,
  onChatAvailability: (chatId, memberIds) =>
    notifyChatAvailability(io, chatId, memberIds),
  limits,
});
app.get("/__e2e/authorize/:account", provider.authorize);
app.use(
  express.static(fileURLToPath(new URL("../../../web/dist/", import.meta.url))),
);

const server = createServer(app);
const io = createRealtimeServer(server, origin, fanout.isReady);
attachChatSocket(io, chats, tokens, redis, undefined, limits);
attachRoomSocket(io, rooms, tokens, undefined, limits);
fanout.attach(io);
server.listen(env.PORT, "127.0.0.1");

process.once("SIGTERM", () => {
  void (async () => {
    await io.close();
    await fanout.close();
    if (mongo.readyState === 1) await mongo.dropDatabase();
    await stores.close();
  })().catch(() => {
    process.exitCode = 1;
  });
});
