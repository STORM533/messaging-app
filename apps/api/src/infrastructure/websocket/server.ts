import type { Server as HttpServer } from "node:http";
import { Server } from "socket.io";

export function createRealtimeServer(
  server: HttpServer,
  trustedOrigin: string,
  isReady = () => true,
) {
  return new Server(server, {
    serveClient: false,
    transports: ["websocket"],
    pingInterval: 10_000,
    pingTimeout: 10_000,
    maxHttpBufferSize: 16 * 1024,
    allowRequest: (request, done) =>
      done(null, isReady() && request.headers.origin === trustedOrigin),
  });
}
