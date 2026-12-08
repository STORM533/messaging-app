import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { SignJWT } from "jose";
import mongoose from "mongoose";
import { createClient } from "redis";
import { Manager, type Socket } from "socket.io-client";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../../src/app.js";
import { loadEnv } from "../../src/config/env.js";
import { createMetrics } from "../../src/infrastructure/metrics.js";
import { createRateLimits } from "../../src/infrastructure/rate-limits.js";
import { createRealtimeFanout } from "../../src/infrastructure/websocket/fanout.js";
import { createRealtimeServer } from "../../src/infrastructure/websocket/server.js";
import { createAppTokens } from "../../src/modules/auth/tokens.js";
import { createChatStore } from "../../src/modules/conversations/chat-store.js";
import { attachChatSocket } from "../../src/modules/conversations/socket.js";
import { attachRoomSocket } from "../../src/modules/rooms/socket.js";
import {
  createActiveRoomCount,
  createRoomStore,
} from "../../src/modules/rooms/store.js";

const mongoUrl = process.env.TEST_CHAT_MONGODB_URI;
const redisUrl = process.env.TEST_OIDC_REDIS_URL;
const origin = "http://localhost:8080";
const signingKey = new Uint8Array(32).fill(20);
const seat = z.object({
  roomCode: z.string().regex(/^[A-Z2-7]{8}$/),
  guestId: z.uuidv4(),
  guestToken: z.string(),
  guestNumbers: z.record(z.uuidv4(), z.int().positive()),
  expiresAt: z.number(),
});

async function fixture(lifetime: number, reservation = 30_000, replicas = 1) {
  if (!mongoUrl || !redisUrl)
    throw new Error("Expected isolated MongoDB and Redis");
  const mongo = await mongoose
    .createConnection(mongoUrl, {
      dbName: "m3_room_" + randomUUID().replaceAll("-", ""),
      serverSelectionTimeoutMS: 3000,
    })
    .asPromise();
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const duplicates = vi.spyOn(redis, "duplicate");
  const tokens = createAppTokens(origin, signingKey);
  const rooms = createRoomStore(redis, tokens, lifetime, reservation);
  const chats = createChatStore(mongo);
  const env = loadEnv({
    MONGODB_URI: mongoUrl,
    REDIS_URL: redisUrl,
    RATE_LIMIT_ROOM_CODE_POINTS: "7",
    RATE_LIMIT_SOCKET_POINTS: "8",
  });
  const nodes = await Promise.all(
    Array.from({ length: replicas }, async () => {
      const fanout = replicas === 1 ? undefined : createRealtimeFanout(redis);
      const metrics = createMetrics({
        checkMongo: async () => mongo.readyState === 1,
        checkRedis: async () => redis.isReady,
        activeRooms: createActiveRoomCount(redis),
      });
      const limits = createRateLimits(redis, env, metrics.rateLimited);
      const server = createServer(
        createApp({
          rooms: { store: rooms, tokens, origin },
          limits,
          metrics,
          isReady: async () => fanout?.isReady() ?? true,
          writeRequestLog: () => {},
        }),
      );
      const gateway = createRealtimeServer(
        server,
        origin,
        fanout?.isReady,
        metrics,
      );
      attachChatSocket(
        gateway,
        chats,
        tokens,
        redis,
        undefined,
        limits,
        metrics,
      );
      attachRoomSocket(gateway, rooms, tokens, undefined, limits, metrics);
      fanout?.attach(gateway);
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Missing test server address");
      await request(server).get("/healthz").expect(200);
      await vi.waitFor(() => expect(fanout?.isReady() ?? true).toBe(true), {
        timeout: 2000,
      });
      return {
        server,
        gateway,
        fanout,
        base: `http://127.0.0.1:${address.port}`,
      };
    }),
  );
  const sockets: Socket[] = [];
  const roomCodes: string[] = [];
  const firstPublisher = duplicates.mock.results[0];
  duplicates.mockRestore();
  const client = request(nodes[0]!.server);
  async function keys(code: string) {
    const result: string[] = [];
    for await (const page of redis.scanIterator({ MATCH: `room:${code}*` }))
      result.push(...page);
    return result;
  }

  async function connect(
    token: string,
    namespace = "/room",
    requestOrigin = origin,
  ) {
    return connectNamespace(newManager(requestOrigin), token, namespace);
  }

  function newManager(requestOrigin = origin, replica = 0) {
    return new Manager(nodes[replica]!.base, {
      transports: ["websocket"],
      extraHeaders: { Origin: requestOrigin },
      reconnection: false,
      autoConnect: false,
      timeout: 1000,
    });
  }

  async function connectNamespace(
    manager: Manager,
    token: string,
    namespace: string,
  ) {
    const socket = manager.socket(namespace, { auth: { token } });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
      socket.connect();
    });
    return socket;
  }

  return {
    tokens,
    client,
    connect,
    newManager,
    connectNamespace,
    keys,
    redis,
    rooms,
    async scrape() {
      const response = await client.get("/metrics").expect(200);
      return response.text;
    },
    failNextPublication() {
      if (firstPublisher?.type !== "return")
        throw new Error("Expected a Redis publisher");
      vi.spyOn(firstPublisher.value, "publish").mockRejectedValueOnce(
        new Error("Fixture publication failed"),
      );
    },
    async expectNoRoomData() {
      const collections = await mongo.listCollections();
      for (const { name } of collections) {
        expect(["chats", "messages", "receipts"]).toContain(name);
        expect(await mongo.collection(name).countDocuments()).toBe(0);
      }
    },
    async create() {
      const response = await client.post("/rooms").expect(201);
      const result = seat.parse(response.body);
      roomCodes.push(result.roomCode);
      return result;
    },
    join: (code: string, replica = 0) =>
      request(nodes[replica]!.server).post(`/rooms/${code}/join`),
    async clean() {
      sockets.forEach((socket) => socket.disconnect());
      await Promise.all(
        nodes.map(async ({ gateway, fanout }) => {
          await gateway.close();
          await fanout?.close();
        }),
      );
      if (redis.isOpen) {
        for (const code of roomCodes) {
          const found = await keys(code);
          if (found.length) await redis.del(found);
        }
        await redis.close();
      }
      await mongo.destroy();
    },
  };
}

function outcome(socket: Promise<Socket>) {
  return socket.then(
    () => "connected",
    (error: unknown) => (error instanceof Error ? error.message : "rejected"),
  );
}

function event(socket: Socket, name: string) {
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${name}`)),
      3000,
    );
    socket.once(name, (value: unknown) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

it.runIf(Boolean(mongoUrl && redisUrl))(
  "serializes joins, isolates namespaces and enforces host controls",
  async () => {
    const f = await fixture(120_000, 30_000, 3);
    try {
      const host = await f.create();
      const { roomCode } = host;
      expect(roomCode).toMatch(/^[A-Z2-7]{8}$/);
      const joins = await Promise.all(
        Array.from({ length: 6 }, () => f.join(roomCode)),
      );
      expect(joins.map((result) => result.status).sort()).toEqual([
        200, 200, 200, 200, 409, 409,
      ]);
      const participants = joins
        .filter((result) => result.status === 200)
        .map((result) => seat.parse(result.body));
      const allocated = [host, ...participants].map(
        ({ guestId, guestNumbers }) => guestNumbers[guestId],
      );
      expect(allocated).not.toContain(undefined);
      expect(new Set(allocated).size).toBe(5);
      const participant = participants[0]!;
      await expect(
        outcome(f.connect(participant.guestToken, "/chat")),
      ).resolves.toBe("unauthorized");
      await expect(
        outcome(
          f.connect(host.guestToken, "/room", "http://other.example.test"),
        ),
      ).resolves.not.toBe("connected");
      const userToken = await f.tokens.issueAccess({
        userId: "123456789012345678901234",
        familyId: randomUUID(),
      });
      await expect(outcome(f.connect(userToken))).resolves.toBe("unauthorized");
      await f.client.post("/rooms/invalid/join").expect(400);
      await f.client
        .post("/rooms")
        .set("Origin", "http://other.example.test")
        .expect(403);

      const hostSocket = await f.connect(host.guestToken);
      const shared = f.newManager(origin, 1);
      const guestSocket = await f.connectNamespace(
        shared,
        participant.guestToken,
        "/room",
      );
      const shortAccess = await new SignJWT({ family: randomUUID() })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setIssuer(origin)
        .setAudience("messaging:user")
        .setSubject("123456789012345678901234")
        .setIssuedAt()
        .setExpirationTime("2s")
        .sign(signingKey);
      const chatSocket = await f.connectNamespace(shared, shortAccess, "/chat");
      const chatExpired = event(chatSocket, "disconnect");
      const typing = event(guestSocket, "typing:update");
      await expect(
        hostSocket.timeout(1500).emitWithAck("typing:start", { roomCode }),
      ).resolves.toEqual({ ok: true });
      await expect(typing).resolves.toEqual({
        roomCode,
        guestId: host.guestId,
        state: "start",
      });

      await expect(
        guestSocket
          .timeout(1500)
          .emitWithAck("room:lock", { roomCode, locked: true }),
      ).resolves.toMatchObject({ ok: false, code: "forbidden" });
      await expect(
        hostSocket.timeout(1500).emitWithAck("message:send", {
          roomCode,
          clientMsgId: "bad",
          body: "😀".repeat(501),
        }),
      ).resolves.toMatchObject({ ok: false, code: "invalid_request" });

      const stale = await f.connectNamespace(
        f.newManager(origin, 2),
        participant.guestToken,
        "/room",
      );
      const staleMessages = vi.fn();
      stale.on("message:new", staleMessages);
      const staleClosed = event(stale, "room:closed");
      const seatKey = `room:${roomCode}:guest:${participant.guestId}`;
      const stored = await f.redis.get(seatKey);
      if (!stored || !stale.id) throw new Error("Expected an active seat");
      const reservation = z
        .object({
          deadline: z.number(),
          devices: z.record(z.string(), z.number()),
        })
        .parse(JSON.parse(stored));
      expect(reservation.devices[stale.id]).toBeGreaterThan(Date.now());
      reservation.devices[stale.id] = Date.now() - 1000;
      await f.redis.set(seatKey, JSON.stringify(reservation), {
        expiration: { type: "KEEPTTL" },
      });
      const delivery = event(guestSocket, "message:new");
      await expect(
        hostSocket.timeout(1500).emitWithAck("message:send", {
          roomCode,
          clientMsgId: "active-device-only",
          body: "hello",
        }),
      ).resolves.toMatchObject({ ok: true });
      await expect(delivery).resolves.toMatchObject({ body: "hello" });
      await expect(staleClosed).resolves.toEqual({ reason: "expired" });
      expect(staleMessages).not.toHaveBeenCalled();
      await expect(chatExpired).resolves.toBe("io server disconnect");
      await expect(
        guestSocket.timeout(1500).emitWithAck("room:join", { roomCode }),
      ).resolves.toMatchObject({ ok: true });

      const removed = event(guestSocket, "room:closed");
      await expect(
        hostSocket.timeout(1500).emitWithAck("room:remove", {
          roomCode,
          guestId: participant.guestId,
        }),
      ).resolves.toMatchObject({ ok: true });
      await expect(removed).resolves.toEqual({ reason: "removed" });
      await f
        .join(roomCode)
        .set("Authorization", "Bearer " + participant.guestToken)
        .expect(401);
      await expect(
        hostSocket
          .timeout(1500)
          .emitWithAck("room:lock", { roomCode, locked: true }),
      ).resolves.toMatchObject({ ok: true, state: { locked: true } });
      await f.join(roomCode).expect(423);
      const blocked = await f
        .join(roomCode, 1)
        .set("X-Real-IP", "192.0.2.2")
        .expect(429);
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
      await f.join(roomCode, 2).expect(429);
      await f
        .join(roomCode, 2)
        .set("Authorization", "Bearer " + host.guestToken)
        .expect(200);

      const before = await f.rooms.inspect(roomCode);
      await expect(
        hostSocket
          .timeout(1500)
          .emitWithAck("room:extend", { roomCode, seconds: 10 }),
      ).resolves.toMatchObject({
        ok: true,
        state: { expiresAt: before.expiresAt + 10_000 },
      });
      const ended = event(hostSocket, "room:closed");
      await expect(
        hostSocket.timeout(1500).emitWithAck("room:end", { roomCode }),
      ).resolves.toMatchObject({ ok: true, reason: "ended" });
      await expect(ended).resolves.toEqual({ reason: "ended" });
      expect(await f.keys(roomCode)).toEqual([]);
      const other = await f.create();
      await f
        .join(other.roomCode)
        .set("Authorization", "Bearer " + host.guestToken)
        .expect(401);
      const limitedSocket = await f.connect(other.guestToken);
      for (let action = 0; action < 8; action++) {
        await expect(
          limitedSocket.timeout(1500).emitWithAck("room:join", {
            roomCode: other.roomCode,
          }),
        ).resolves.toMatchObject({ ok: true });
      }
      await expect(
        limitedSocket.timeout(1500).emitWithAck("room:join", {
          roomCode: other.roomCode,
        }),
      ).resolves.toMatchObject({
        ok: false,
        code: "rate_limited",
        retryAfter: expect.any(Number),
      });
      const remote = seat.parse(
        (await f.join(other.roomCode, 2).expect(200)).body,
      );
      const receiving = await f.connectNamespace(
        f.newManager(origin, 2),
        remote.guestToken,
        "/room",
      );
      const newSender = await f.connectNamespace(
        f.newManager(origin),
        other.guestToken,
        "/room",
      );
      const disconnected = event(receiving, "disconnect");
      f.failNextPublication();
      newSender.emit("message:send", {
        roomCode: other.roomCode,
        body: "committed before publish",
        clientMsgId: "publish-recovery",
      });
      await expect(disconnected).resolves.toBe("transport close");
      const reconnected = await f.connectNamespace(
        f.newManager(origin, 2),
        remote.guestToken,
        "/room",
      );
      await expect(
        reconnected
          .timeout(1500)
          .emitWithAck("room:join", { roomCode: other.roomCode }),
      ).resolves.toMatchObject({
        ok: true,
        messages: [{ body: "committed before publish" }],
      });
      await f.expectNoRoomData();
    } finally {
      await f.clean();
    }
  },
);

it.runIf(Boolean(mongoUrl && redisUrl))(
  "retains recent Redis history and deletes rooms and guest credentials on closure",
  async () => {
    const f = await fixture(9000, 2500);
    try {
      const roomCount = async () =>
        Number((await f.scrape()).match(/^rooms_active (\d+)$/m)?.[1]);
      const previous = await roomCount();
      const host = await f.create();
      expect(await roomCount()).toBe(previous + 1);
      const { roomCode } = host;
      const hostSocket = await f.connect(host.guestToken);
      const live = event(hostSocket, "message:new");
      const first = { roomCode, clientMsgId: "first", body: "😀".repeat(500) };
      const ack = z
        .object({ serverId: z.uuidv4() })
        .parse(
          await hostSocket.timeout(1500).emitWithAck("message:send", first),
        );
      await expect(live).resolves.toMatchObject({ id: ack.serverId });
      await expect(
        hostSocket.timeout(1500).emitWithAck("message:send", first),
      ).resolves.toMatchObject({ ok: true, serverId: ack.serverId });
      const metrics = await f.scrape();
      expect(metrics).toMatch(/^messages_total\{mode="room"\} 1$/m);
      expect(metrics).toMatch(
        /^message_delivery_seconds_count\{mode="room"\} 1$/m,
      );

      // Exercise the same bounded Redis write path without waiting on 200 network round trips.
      const parsedHost = { roomCode, guestId: host.guestId };
      const device = "fixture-device";
      await f.rooms.attach(parsedHost, device);
      for (let i = 0; i < 200; ++i) {
        await f.rooms.send(parsedHost, device, {
          clientMsgId: `fixture-${i}`,
          body: "fixture",
        });
      }
      await f.rooms.detach(parsedHost, device);
      const keys = await f.keys(roomCode);
      const deadlines = await Promise.all(
        keys.map((key) => f.redis.pExpireTime(key)),
      );
      expect(keys).toHaveLength(4);
      expect(new Set(deadlines).size).toBe(1);
      const joined = await f.join(roomCode).expect(200);
      const participant = seat.parse(joined.body);
      const guestSocket = await f.connect(participant.guestToken);
      const page = z
        .object({ messages: z.array(z.object({ sequence: z.number() })) })
        .parse(
          await guestSocket
            .timeout(1500)
            .emitWithAck("room:join", { roomCode }),
        );
      expect(page.messages.map(({ sequence }) => sequence)).toEqual(
        Array.from({ length: 200 }, (_, index) => index + 2),
      );
      guestSocket.disconnect();
      const rejoin = await f
        .join(roomCode)
        .set("Authorization", "Bearer " + participant.guestToken)
        .expect(200);
      const returned = seat.parse(rejoin.body);
      expect(returned.guestId).toBe(participant.guestId);
      expect(returned.guestNumbers[returned.guestId]).toBe(
        participant.guestNumbers[participant.guestId],
      );
      const reclaimed = await f.connect(participant.guestToken);
      await expect(
        reclaimed.timeout(1500).emitWithAck("room:leave", { roomCode }),
      ).resolves.toMatchObject({ ok: true });
      await expect(
        hostSocket.timeout(1500).emitWithAck("room:leave", { roomCode }),
      ).resolves.toMatchObject({ ok: true, reason: "empty" });
      expect(await f.keys(roomCode)).toEqual([]);
      expect(await roomCount()).toBe(previous);

      const abandoned = await f.create();
      const dropped = await f.connect(abandoned.guestToken);
      dropped.disconnect();
      await vi.waitFor(
        async () => {
          expect(await f.keys(abandoned.roomCode)).toEqual([]);
        },
        { timeout: 4000, interval: 100 },
      );
      await expect(outcome(f.connect(abandoned.guestToken))).resolves.toBe(
        "closed",
      );
      const short = await createRoomStore(f.redis, f.tokens, 1200).create();
      const expiring = await f.connect(short.guestToken);
      const expired = event(expiring, "room:closed");
      await expect(expired).resolves.toEqual({ reason: "expired" });
      expect(await f.keys(short.roomCode)).toEqual([]);
      await f.redis.close();
      await f.client.post("/rooms").expect(503);
      expect(await f.scrape()).toMatch(/^rooms_active nan$/im);
      expect(await f.scrape()).toMatch(/^redis_up 0$/m);
      await f.expectNoRoomData();
    } finally {
      await f.clean();
    }
  },
  15000,
);
