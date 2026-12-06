import { createServer } from "node:http";
import { createApp } from "./app.js";
import { loadAuthEnv } from "./config/auth-env.js";
import { loadEnv } from "./config/env.js";
import { startDatastores } from "./infrastructure/datastores.js";
import { createRealtimeFanout } from "./infrastructure/websocket/fanout.js";
import { createRealtimeServer } from "./infrastructure/websocket/server.js";
import { googleConfiguration } from "./modules/auth/oidc.js";
import { createAppTokens } from "./modules/auth/tokens.js";
import { createChatStore } from "./modules/conversations/chat-store.js";
import { attachChatSocket } from "./modules/conversations/socket.js";
import { createRoomStore } from "./modules/rooms/store.js";
import { attachRoomSocket } from "./modules/rooms/socket.js";

const {
  PORT: port,
  MONGODB_URI,
  REDIS_URL,
  ROOM_TTL_SECONDS,
} = loadEnv(process.env);
const auth = loadAuthEnv(process.env);
const { isReady, mongo, redis } = startDatastores(MONGODB_URI, REDIS_URL);
const tokens = auth ? createAppTokens(auth.origin, auth.signingKey) : undefined;
const chats = auth?.google ? createChatStore(mongo) : undefined;
const rooms = tokens
  ? createRoomStore(redis, tokens, ROOM_TTL_SECONDS * 1000)
  : undefined;
const fanout = auth ? createRealtimeFanout(redis) : undefined;

const app = createApp({
  isReady: async () => (!fanout || fanout.isReady()) && (await isReady()),
  ...(auth?.google &&
    tokens &&
    chats && {
      chats,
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
if (auth && tokens && rooms && fanout) {
  const io = createRealtimeServer(server, auth.origin, fanout.isReady);
  if (chats) attachChatSocket(io, chats, tokens, redis);
  attachRoomSocket(io, rooms, tokens);
  fanout.attach(io);
  server.once("close", fanout.close);
}

server.listen(port, () => {
  console.log(JSON.stringify({ event: "api_listening", port }));
});
