import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { createApp } from "./app.js";
import { loadAuthEnv } from "./config/auth-env.js";
import { loadEnv } from "./config/env.js";
import { BackupControl } from "./infrastructure/backup-control.js";
import { startDatastores } from "./infrastructure/datastores.js";
import { createDrain } from "./infrastructure/drain.js";
import { createMetrics } from "./infrastructure/metrics.js";
import { createRateLimits } from "./infrastructure/rate-limits.js";
import { createRealtimeFanout } from "./infrastructure/websocket/fanout.js";
import { createRealtimeServer } from "./infrastructure/websocket/server.js";
import { googleConfiguration } from "./modules/auth/oidc.js";
import { createAppTokens } from "./modules/auth/tokens.js";
import { createChatStore } from "./modules/conversations/chat-store.js";
import {
  attachChatSocket,
  notifyChatAvailability,
} from "./modules/conversations/socket.js";
import {
  createActiveRoomCount,
  createRoomStore,
} from "./modules/rooms/store.js";
import { attachRoomSocket } from "./modules/rooms/socket.js";

const env = loadEnv(process.env);
const { PORT: port, MONGODB_URI, REDIS_URL, ROOM_TTL_SECONDS } = env;
const auth = loadAuthEnv(process.env);
const {
  isReady,
  checkMongo,
  checkRedis,
  mongo,
  redis,
  close: closeDatastores,
} = startDatastores(MONGODB_URI, REDIS_URL);
const drain = createDrain();
const metrics = createMetrics({
  checkMongo,
  checkRedis,
  activeRooms: createActiveRoomCount(redis),
});
const limits = createRateLimits(redis, env, metrics.rateLimited);
const tokens = auth ? createAppTokens(auth.origin, auth.signingKey) : undefined;
const backup = new BackupControl(process.env.BACKUP_CONTROL_DIR);
const chats = auth?.google ? createChatStore(mongo, backup) : undefined;
const rooms = tokens
  ? createRoomStore(redis, tokens, ROOM_TTL_SECONDS * 1000)
  : undefined;
const fanout = auth ? createRealtimeFanout(redis) : undefined;

const app = createApp({
  backup,
  isReady: async () => (!fanout || fanout.isReady()) && (await isReady()),
  isDraining: drain.isDraining,
  limits,
  metrics,
  ...(auth?.google &&
    tokens &&
    chats && {
      chats,
      onChatAvailability: (chatId, memberIds) => {
        if (io) notifyChatAvailability(io, chatId, memberIds);
      },
      auth: {
        callback: auth.google.callback,
        configuration: googleConfiguration(
          auth.google.clientId,
          auth.google.clientSecret,
        ),
        tokens,
        mongo,
        redis,
      },
    }),
  ...(auth &&
    tokens &&
    rooms && { rooms: { store: rooms, tokens, origin: auth.origin } }),
  writeRequestLog: (record) => console.log(JSON.stringify(record)),
});
const server = createServer(app);
const upgrades = new Set<Duplex>();
const io =
  auth && fanout
    ? createRealtimeServer(
        server,
        auth.origin,
        () => !drain.isDraining() && fanout.isReady(),
        metrics,
      )
    : undefined;
if (io && tokens && rooms && fanout) {
  if (chats) attachChatSocket(io, chats, tokens, redis, drain, limits, metrics);
  attachRoomSocket(io, rooms, tokens, drain, limits, metrics);
  fanout.attach(io, metrics.setConnections);
  server.on("upgrade", (_request, connection) => {
    upgrades.add(connection);
    connection.once("close", () => upgrades.delete(connection));
  });
}

server.listen(port, () => {
  const address = server.address();
  if (address && typeof address !== "string")
    console.log(JSON.stringify({ event: "api_listening", port: address.port }));
});

function stop(signal: NodeJS.Signals) {
  if (drain.isDraining()) return;
  const idle = drain.start();
  const timer = setTimeout(() => {
    console.error(JSON.stringify({ event: "api_drain_timeout", signal }));
    process.exit(1);
  }, 19_000).unref();
  void (async () => {
    await idle;
    if (io) {
      // Give peers time for WebSocket close handshakes before cutting dead peers off.
      const closeUpgrades = setTimeout(() => {
        for (const connection of upgrades) connection.destroy();
      }, 1000).unref();
      try {
        await io.close();
      } finally {
        clearTimeout(closeUpgrades);
      }
    } else {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await drain.waitForCleanup();
    await fanout?.close();
    await closeDatastores();
    clearTimeout(timer);
    console.log(JSON.stringify({ event: "api_drained", signal }));
  })().catch(() => {
    console.error(JSON.stringify({ event: "api_drain_failed", signal }));
    process.exitCode = 1;
  });
}

process.once("SIGTERM", stop);
process.once("SIGINT", stop);
