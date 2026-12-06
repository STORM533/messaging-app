import { once } from "node:events";

// Executed on stdin inside the selected API replica. No application identity is needed.
const mode = process.argv[2];
if (mode === "ready") {
  const response = await fetch("http://127.0.0.1:3000/readyz", {
    signal: AbortSignal.timeout(4_000),
  });
  if (response.status !== 200 || (await response.json()).status !== "ready")
    process.exit(1);
} else if (mode === "socket") {
  const origin =
    process.env.APP_ORIGIN || new URL(process.env.GOOGLE_CALLBACK_URL).origin;
  const socket = new WebSocket(
    "ws://nginx:8080/socket.io/?EIO=4&transport=websocket",
    { headers: { Origin: origin } },
  );
  const timeout = setTimeout(() => process.exit(1), 5_000);
  socket.onerror = socket.onclose = () => process.exit(1);

  async function readPacket(prefix) {
    for (let count = 0; count < 4; count++) {
      const [{ data }] = await once(socket, "message");
      if (typeof data !== "string" || data.length > 4096)
        throw new Error("Invalid WebSocket text frame");
      if (data === "2") {
        socket.send("3"); // Engine.IO heartbeat.
        continue;
      }
      if (!data.startsWith(prefix)) throw new Error("Unexpected packet type");
      const payload = JSON.parse(data.slice(prefix.length));
      if (typeof payload?.sid !== "string") throw new Error("Missing session ID");
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(payload.sid))
        throw new Error("Invalid session ID");
      return payload;
    }
    throw new Error("Too many heartbeat frames");
  }

  const opening = await readPacket("0");
  if (!Array.isArray(opening.upgrades)) throw new Error("Invalid Engine.IO open");
  for (const interval of [opening.pingInterval, opening.pingTimeout]) {
    if (!Number.isSafeInteger(interval) || interval <= 0)
      throw new Error("Invalid Engine.IO heartbeat interval");
  }
  socket.send("40"); // Socket.IO CONNECT for the default namespace.
  await readPacket("40"); // Require a separate namespace acknowledgement.
  clearTimeout(timeout);
  socket.close();
  process.exit(0);
} else {
  process.exit(1);
}
