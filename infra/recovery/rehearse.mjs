import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { io } = createRequire(resolve(repo, "package.json"))("socket.io-client");
const { createAppTokens } = await import(
  pathToFileURL(resolve(repo, "apps/api/dist/modules/auth/tokens.js"))
);
const project = "messaging-chaos-" + randomBytes(8).toString("hex");
const origin = "http://localhost";
let base;
const key = randomBytes(32);
const env = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  MESSAGING_PORT: "0",
  APP_ORIGIN: origin,
  APP_JWT_KEY: key.toString("base64url"),
  GOOGLE_CLIENT_ID: "fixture-client",
  GOOGLE_CLIENT_SECRET: "fixture-secret",
  GOOGLE_CALLBACK_URL: origin + "/auth/callback",
  RATE_LIMIT_ROOM_CODE_POINTS: "3",
};
const tokens = createAppTokens(origin, key);
const users = [1, 2, 3].map((i) => String(i).padStart(24, "1"));
const sockets = [];
const persistedIds = [];
let mongoPaused = false;
const docker = (...args) =>
  execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
    cwd: repo,
    env,
    encoding: "utf8",
    timeout: 90_000,
  }).trim();
const composeArgs = ["compose", "--env-file", "/dev/null", "-p", project];
const compose = (...args) => docker(...composeArgs, ...args);
const dockerAsync = (...args) =>
  promisify(execFile)(
    "docker",
    ["--host", "unix:///var/run/docker.sock", ...args],
    { cwd: repo, env, timeout: 90_000 },
  );
const credentials = await Promise.all(
  users.map((userId) => tokens.issueAccess({ userId, familyId: randomUUID() })),
);

async function until(check, timeout = 14_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error("Condition did not become true before the deadline");
}

function statusCheck(container) {
  return Number(
    docker(
      "exec",
      container,
      "node",
      "-e",
      "fetch('http://127.0.0.1:3000/readyz').then(r => console.log(r.status), () => console.log(0))",
    ),
  );
}

function event(socket, name) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`Expired waiting for ${name}`)),
      3000,
    );
    socket.once(name, (value) => {
      clearTimeout(timeout);
      resolve(value);
    });
  });
}

async function socketFor(index) {
  const socket = io(base + "/chat", {
    auth: { token: credentials[index] },
    transports: ["websocket"],
    extraHeaders: { Origin: origin },
    forceNew: true,
    autoConnect: false,
    reconnection: false,
    timeout: 2000,
  });
  sockets[index] = socket;
  await until(async () => {
    if (socket.connected) return true;
    const failure = await new Promise((resolve) => {
      const connected = () => {
        socket.off("connect_error", errored);
        resolve(undefined);
      };
      const errored = (error) => {
        socket.off("connect", connected);
        resolve(error.message);
      };
      socket.once("connect", connected);
      socket.once("connect_error", errored);
      socket.connect();
    });
    if (failure) console.error(`Chat connection ${index} retried: ${failure}`);
    return socket.connected;
  });
  return socket;
}

async function send(sender, chatId, ...recipients) {
  const received = recipients.map((socket) => event(socket, "message:new"));
  const result = await sender.timeout(2500).emitWithAck("message:send", {
    chatId,
    body: "fixture",
    clientMsgId: randomUUID(),
  });
  assert.equal(result.ok, true);
  persistedIds.push(result.serverId);
  for (const message of await Promise.all(received))
    assert.equal(message.id, result.serverId);
  return result.serverId;
}

async function request(path, method = "GET", token, body) {
  return fetch(base + path, {
    method,
    headers: {
      Origin: origin,
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

try {
  compose("up", "-d", "--build", "--wait", "--wait-timeout", "120");
  const address = compose("port", "nginx", "8080");
  assert.match(address, /^127[.]0[.]0[.]1:[0-9]+$/);
  base = "http://" + address;
  compose(
    "exec",
    "-T",
    "mongo",
    "mongosh",
    "mongodb://mongo:27017/messaging_app",
    "--quiet",
    "--norc",
    "--eval",
    `db.users.insertMany([${users.map((id) => `{_id:ObjectId("${id}")}`)}]);`,
  );
  const nodes = compose("ps", "-q", "app").split("\n");
  assert.equal(nodes.length, 3);
  for (const node of nodes) assert.equal(statusCheck(node), 200);
  const room = await request("/rooms", "POST");
  assert.equal(room.status, 201);
  const { roomCode } = await room.json();
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal(
      (await request(`/rooms/${roomCode}/join`, "POST")).status,
      200,
    );
  }
  const limited = await request(`/rooms/${roomCode}/join`, "POST");
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("Retry-After")) > 0);

  const group = await request("/chats", "POST", credentials[0], {
    type: "group",
    name: "M4 fixture",
    participantIds: users.slice(1),
  });
  assert.equal(group.status, 200);
  const { id: chatId } = await group.json();
  for (let index = 0; index < users.length; index++) await socketFor(index);
  console.log("Three chat clients connected through Nginx");
  const first = await send(sockets[0], chatId, ...sockets);
  const updates = sockets.map((socket) => event(socket, "message:updated"));
  const edit = await sockets[0].timeout(2500).emitWithAck("message:edit", {
    chatId,
    messageId: first,
    revision: 0,
    body: "revised fixture",
  });
  assert.equal(edit.ok, true);
  for (const update of await Promise.all(updates)) {
    assert.equal(update.id, first);
    assert.equal(update.revision, 1);
    assert.equal(update.body, "revised fixture");
  }
  const stoppedAt = performance.now();
  await dockerAsync("kill", nodes[2]);
  await until(() => sockets.filter((socket) => socket.connected).length === 2);
  const socketDropMs = Math.round(performance.now() - stoppedAt);
  const dropped = sockets.findIndex((socket) => !socket.connected);
  const surviving = sockets.filter((socket) => socket.connected);
  const missed = await send(surviving[0], chatId, ...surviving);
  const recovered = await socketFor(dropped);
  const replay = await recovered
    .timeout(2500)
    .emitWithAck("message:resume", { chatId, after: first });
  assert.equal(replay.ok, true);
  assert.deepEqual(
    replay.messages.map(({ id }) => id),
    [missed],
  );

  const appRecoveryMs = Math.round(performance.now() - stoppedAt);
  await dockerAsync("start", nodes[2]);
  await until(() => statusCheck(nodes[2]) === 200);
  console.log(
    "After one API was killed, survivors delivered and the reconnect recovered the missed message",
  );
  const lostAccess = event(sockets[2], "chat:availability");
  const removed = await request(
    `/chats/${chatId}/members/${users[2]}`,
    "DELETE",
    credentials[0],
  );
  assert.equal(removed.status, 200);
  assert.equal((await lostAccess).chatId, chatId);
  const removedEvents = [];
  sockets[2].on("message:new", (message) => removedEvents.push(message.id));
  assert.equal(
    (
      await sockets[2].timeout(2000).emitWithAck("message:send", {
        chatId,
        clientMsgId: randomUUID(),
        body: "fixture",
      })
    ).code,
    "not_found",
  );
  assert.equal(
    (await request(`/chats/${chatId}/messages`, "GET", credentials[2])).status,
    404,
  );
  sockets[2].on("message:updated", (message) => removedEvents.push(message.id));
  const deleted = event(sockets[1], "message:updated");
  const deletion = await sockets[0]
    .timeout(2500)
    .emitWithAck("message:delete", {
      chatId,
      messageId: first,
      revision: 1,
    });
  assert.equal(deletion.ok, true);
  assert.equal((await deleted).body, "Message deleted");
  const last = await send(sockets[0], chatId, sockets[1]);
  await delay(100);
  assert.deepEqual(removedEvents, []);

  console.log("Removed member lost reads, sends and subsequent delivery");
  const redisDisconnected = sockets.map((socket) =>
    event(socket, "disconnect"),
  );
  await dockerAsync(...composeArgs, "stop", "-t", "1", "redis");
  await Promise.all(redisDisconnected);
  for (const node of nodes.slice(0, 2))
    await until(() => statusCheck(node) === 503);
  assert.equal((await request("/rooms", "POST")).status, 503);
  const redisStartedAt = performance.now();
  compose("start", "redis");
  for (const node of nodes) await until(() => statusCheck(node) === 200);
  assert.equal((await request(`/rooms/${roomCode}/join`, "POST")).status, 404);
  console.log(
    "Redis readiness recovered and the previous temporary room closed",
  );
  for (const socket of sockets) socket.disconnect();
  await socketFor(0);
  await socketFor(1);
  const afterRestart = await send(sockets[0], chatId, sockets[1]);
  const afterRedis = await sockets[1]
    .timeout(2500)
    .emitWithAck("message:resume", { chatId, after: last });
  assert.deepEqual(
    afterRedis.messages.map(({ id }) => id),
    [afterRestart],
  );

  const redisRecoveryMs = Math.round(performance.now() - redisStartedAt);

  compose("pause", "mongo");
  mongoPaused = true;
  for (const node of nodes) await until(() => statusCheck(node) === 503);
  const mongoStartedAt = performance.now();
  compose("unpause", "mongo");
  mongoPaused = false;
  for (const node of nodes) await until(() => statusCheck(node) === 200);
  await send(sockets[0], chatId, sockets[1]);
  const mongoRecoveryMs = Math.round(performance.now() - mongoStartedAt);

  const history = await request(
    `/chats/${chatId}/messages`,
    "GET",
    credentials[1],
  );
  assert.equal(history.status, 200);
  const original = (await history.json()).messages.find(
    (item) => item.id === first,
  );
  assert.equal(original.revision, 2);
  assert.equal(original.body, "Message deleted");
  console.log(
    "Revision fan-out, membership refresh and durable deletion passed",
  );

  const observed = JSON.parse(
    compose(
      "exec",
      "-T",
      "mongo",
      "mongosh",
      "mongodb://mongo:27017/messaging_app",
      "--quiet",
      "--norc",
      "--eval",
      "JSON.stringify(db.messages.find().sort({sequence:1}).toArray().map(message => message._id.toHexString()))",
    ),
  );
  assert.equal(new Set(observed).size, observed.length);
  assert.deepEqual(observed, persistedIds);
  for (const elapsed of [appRecoveryMs, redisRecoveryMs, mongoRecoveryMs])
    assert.ok(elapsed < 30_000, "Recovery exceeded the 30 second target");
  console.log(
    JSON.stringify({
      replicas: 3,
      socketDropMs,
      appRecoveryMs,
      redisRecoveryMs,
      mongoRecoveryMs,
      persistedAndObserved: observed.length,
      guestRoomClosedAfterRedisRestart: true,
    }),
  );
} finally {
  sockets.forEach((socket) => socket.disconnect());
  if (mongoPaused) compose("unpause", "mongo");
  compose("down", "--volumes", "--rmi", "local");
}
