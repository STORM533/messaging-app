import { createServer } from "node:http";
import { createApp } from "./app.js";
import { loadAuthEnv } from "./config/auth-env.js";
import { loadEnv } from "./config/env.js";
import { startDatastores } from "./infrastructure/datastores.js";
import { googleConfiguration } from "./modules/auth/oidc.js";
import { createAppTokens } from "./modules/auth/tokens.js";
import { createChatStore } from "./modules/conversations/chat-store.js";
import { attachChatSocket } from "./modules/conversations/socket.js";

const { PORT: port, MONGODB_URI, REDIS_URL } = loadEnv(process.env);
const auth = loadAuthEnv(process.env);
const { isReady, mongo, redis } = startDatastores(MONGODB_URI, REDIS_URL);
const tokens = auth
  ? createAppTokens(auth.callback.origin, auth.signingKey)
  : undefined;
const chats = tokens ? createChatStore(mongo) : undefined;
const app = createApp({
  isReady,
  ...(auth &&
    tokens &&
    chats && {
      chats,
      auth: {
        callback: auth.callback,
        configuration: googleConfiguration(auth.clientId, auth.clientSecret),
        tokens,
        mongo,
        redis,
      },
    }),
  writeRequestLog: (record) => console.log(JSON.stringify(record)),
});
const server = createServer(app);
if (auth && tokens && chats)
  attachChatSocket(server, chats, tokens, auth.callback.origin, redis);

server.listen(port, () => {
  console.log(JSON.stringify({ event: "api_listening", port }));
});
