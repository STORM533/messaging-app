import { createServer } from "node:http";
import { createApp } from "./app.js";
import { loadAuthEnv } from "./config/auth-env.js";
import { loadEnv } from "./config/env.js";
import { startDatastores } from "./infrastructure/datastores.js";
import { googleConfiguration } from "./modules/auth/oidc.js";

const { PORT: port, MONGODB_URI, REDIS_URL } = loadEnv(process.env);
const auth = loadAuthEnv(process.env);
const { isReady, mongo, redis } = startDatastores(MONGODB_URI, REDIS_URL);
const app = createApp({
  isReady,
  ...(auth && {
    auth: {
      callback: auth.callback,
      configuration: googleConfiguration(auth.clientId, auth.clientSecret),
      signingKey: auth.signingKey,
      mongo,
      redis,
    },
  }),
  writeRequestLog: (record) => console.log(JSON.stringify(record)),
});
const server = createServer(app);

server.listen(port, () => {
  console.log(JSON.stringify({ event: "api_listening", port }));
});
