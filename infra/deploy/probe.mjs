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
  let opened = false;
  socket.onmessage = ({ data }) => {
    if (!opened && data.startsWith("0") && JSON.parse(data.slice(1)).sid) {
      opened = true;
      socket.send("40"); // Socket.IO CONNECT for the default namespace.
    } else if (opened && data.startsWith("40") && JSON.parse(data.slice(2)).sid) {
      clearTimeout(timeout);
      socket.close();
      process.exit(0);
    } else if (data === "2") {
      socket.send("3");
    } else {
      process.exit(1);
    }
  };
  socket.onerror = socket.onclose = () => process.exit(1);
} else {
  process.exit(1);
}
