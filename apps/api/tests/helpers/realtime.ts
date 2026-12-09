import { once } from "node:events";
import type { Server } from "node:http";
import type { Socket } from "socket.io-client";

export async function listenOnLoopback(server: Server) {
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a loopback TCP server");
  }
  return `http://127.0.0.1:${address.port}`;
}

export async function connectTestSocket(socket: Socket) {
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("connect_error", reject);
    socket.connect();
  });
  return socket;
}
