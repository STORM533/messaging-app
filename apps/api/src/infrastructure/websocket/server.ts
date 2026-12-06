import type { Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import type { Metrics } from "../metrics.js";

export function createRealtimeServer(
  server: HttpServer,
  trustedOrigin: string,
  isReady = () => true,
  metrics?: Pick<Metrics, "socketAuthFailure">,
) {
  return new Server(server, {
    serveClient: false,
    transports: ["websocket"],
    pingInterval: 10_000,
    pingTimeout: 10_000,
    maxHttpBufferSize: 16 * 1024,
    allowRequest: (request, done) => {
      if (!isReady()) {
        done(null, false);
        return;
      }
      const trusted = request.headers.origin === trustedOrigin;
      if (!trusted) metrics?.socketAuthFailure("socket_origin");
      done(null, trusted);
    },
  });
}
