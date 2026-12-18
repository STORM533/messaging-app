import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import mongoose from "mongoose";
import { io, type Socket } from "socket.io-client";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../../src/app.js";
import { createAppTokens } from "../../src/modules/auth/tokens.js";
import { createChatStore } from "../../src/modules/conversations/chat-store.js";
import { createRealtimeServer } from "../../src/infrastructure/websocket/server.js";
import { attachChatSocket } from "../../src/modules/conversations/socket.js";
import { connectTestMongo, connectTestRedis } from "../helpers/datastores.js";
import { connectTestSocket, listenOnLoopback } from "../helpers/realtime.js";

const mongoUrl = process.env.TEST_CHAT_MONGODB_URI;
const redisUrl = process.env.TEST_OIDC_REDIS_URL;
const origin = "http://localhost:8080";

it.runIf(Boolean(mongoUrl && redisUrl))(
  "authorizes direct chat and resumes durable messages after a disconnect",
  async () => {
    if (!mongoUrl || !redisUrl)
      throw new Error("Expected a disposable MongoDB replica set and Redis");
    const mongo = await connectTestMongo(mongoUrl, "m2_chat_");
    const redis = await connectTestRedis(redisUrl);
    const sockets: Socket[] = [];
    const tokens = createAppTokens(origin, new Uint8Array(32).fill(19));
    const chats = createChatStore(mongo);
    const app = createApp({
      auth: {
        callback: new URL("/auth/callback", origin),
        configuration: async () => {
          throw new Error("Unused OIDC fixture");
        },
        mongo,
        redis: { set: async () => null, getDel: async () => null },
        tokens,
      },
      chats,
      isReady: async () => true,
      writeRequestLog: () => {},
    });
    const server = createServer(app);
    const gateway = createRealtimeServer(server, origin);
    attachChatSocket(gateway, chats, tokens, redis);

    try {
      const users = Array.from(
        { length: 3 },
        () => new mongoose.Types.ObjectId(),
      );
      const [first, second, outsider] = users.map((id) => id.toHexString());
      if (!first || !second || !outsider)
        throw new Error("Expected fixture users");
      await mongo.collection("users").insertMany(
        users.map((_id, index) => ({
          _id,
          issuer: "https://accounts.google.com",
          subject: "fixture-" + index,
          displayName: index === 2 ? "Former Name" : "Shared",
          ...(index === 2 && { customDisplayName: "Third" }),
        })),
      );
      const [firstToken, secondToken, outsiderToken] = await Promise.all(
        [first, second, outsider].map((userId) =>
          tokens.issueAccess({ userId, familyId: randomUUID() }),
        ),
      );
      if (!firstToken || !secondToken || !outsiderToken)
        throw new Error("Expected fixture tokens");
      const guest = await tokens.issueGuest(
        { guestId: randomUUID(), roomCode: "ABCDEFG2" },
        new Date(Date.now() + 60_000),
      );
      const base = await listenOnLoopback(server);

      async function connect(token: string, requestOrigin = origin) {
        const socket = io(`${base}/chat`, {
          auth: { token },
          transports: ["websocket"],
          extraHeaders: { Origin: requestOrigin },
          reconnection: false,
          autoConnect: false,
          timeout: 1000,
        });
        sockets.push(socket);
        return connectTestSocket(socket);
      }

      const client = request(server);
      await client
        .get("/chats")
        .set("Authorization", "Bearer " + guest)
        .expect(401);
      await client
        .post("/chats")
        .set("Authorization", "Bearer " + firstToken)
        .send({ type: "direct", participantId: second, creatorId: outsider })
        .expect(400, { status: "invalid_request" });
      const created = await client
        .post("/chats")
        .set("Authorization", "Bearer " + firstToken)
        .send({ type: "direct", participantId: second })
        .expect(200);
      const parsed = z.object({ id: z.string() }).parse(created.body);
      const chatId = parsed.id;
      const chatByName = (token: string, participantName: string) =>
        client
          .post("/chats")
          .set("Authorization", "Bearer " + token)
          .send({ type: "direct", participantName });
      await chatByName(outsiderToken, "sHaReD").expect(409, {
        status: "ambiguous_name",
      });
      await chatByName(firstToken, "Former Name").expect(404, {
        status: "recipient_not_found",
      });
      const resolved = await chatByName(firstToken, "SHARED").expect(200);
      expect(resolved.body).toEqual(created.body);
      expect(resolved.body.memberProfiles).toEqual(
        [first, second].sort().map((id) => ({ id, displayName: "Shared" })),
      );
      await client
        .get("/chats")
        .set("Authorization", "Bearer " + secondToken)
        .expect(200)
        .expect(({ body }) => {
          const list = z
            .object({ chats: z.array(z.object({ id: z.string() })) })
            .parse(body);
          expect(list.chats.map(({ id }) => id)).toContain(chatId);
        });
      await client
        .get(`/chats/${chatId}/messages`)
        .set("Authorization", "Bearer " + outsiderToken)
        .expect(404);

      await expect(connect(guest)).rejects.toThrow("unauthorized");
      await expect(
        connect(firstToken, "http://untrusted.example.test"),
      ).rejects.toThrow();
      const sender = await connect(firstToken);
      const receiver = await connect(secondToken);
      const otherDevice = await connect(secondToken);
      await vi.waitFor(async () =>
        expect(await redis.zCard(`presence:${second}`)).toBe(2),
      );
      otherDevice.disconnect();
      await vi.waitFor(async () =>
        expect(await redis.zCard(`presence:${second}`)).toBe(1),
      );
      await expect(
        sender.timeout(2000).emitWithAck("presence:get", { chatId }),
      ).resolves.toMatchObject({
        ok: true,
        members: expect.arrayContaining([{ userId: second, state: "online" }]),
      });
      const typing = new Promise<unknown>((resolve) =>
        receiver.once("typing:update", resolve),
      );
      await expect(
        sender.timeout(2000).emitWithAck("typing:start", { chatId }),
      ).resolves.toEqual({ ok: true });
      await expect(typing).resolves.toEqual({
        chatId,
        userId: first,
        state: "start",
      });

      const firstInput = { chatId, clientMsgId: "fixture-one", body: "first" };
      await expect(
        sender.timeout(2000).emitWithAck("message:send", {
          ...firstInput,
          senderId: outsider,
        }),
      ).resolves.toEqual({ ok: false, code: "invalid_request" });
      const live = new Promise<unknown>((resolve) =>
        receiver.once("message:new", resolve),
      );
      sender.emit("message:send", firstInput);
      const delivered = z
        .object({ id: z.string(), sequence: z.literal(1) })
        .parse(await live);
      await expect(
        sender.timeout(2000).emitWithAck("message:send", firstInput),
      ).resolves.toMatchObject({ ok: true, serverId: delivered.id });

      receiver.disconnect();
      const secondInput = {
        chatId,
        clientMsgId: "fixture-two",
        body: "second",
      };
      const secondAck = z
        .object({ ok: z.literal(true), serverId: z.string() })
        .parse(
          await sender.timeout(2000).emitWithAck("message:send", secondInput),
        );

      const resumed = await connect(secondToken);
      await expect(
        resumed
          .timeout(2000)
          .emitWithAck("message:resume", { chatId, after: delivered.id }),
      ).resolves.toMatchObject({
        ok: true,
        messages: [{ id: secondAck.serverId, sequence: 2 }],
        nextCursor: null,
      });
      expect(await mongo.collection("messages").countDocuments()).toBe(2);

      async function unread() {
        const response = await client
          .get("/chats")
          .set("Authorization", "Bearer " + secondToken)
          .expect(200);
        const data = z
          .object({
            chats: z.array(
              z.object({ id: z.string(), unreadCount: z.number() }),
            ),
          })
          .parse(response.body);
        return data.chats.find(({ id }) => id === chatId)?.unreadCount;
      }

      expect(await unread()).toBe(2);
      await expect(
        resumed.timeout(2000).emitWithAck("message:delivered", {
          chatId,
          lastDeliveredId: secondAck.serverId,
        }),
      ).resolves.toMatchObject({
        ok: true,
        lastDeliveredId: secondAck.serverId,
        lastReadId: null,
      });
      expect(await unread()).toBe(2);
      const receiptEvent = new Promise<unknown>((resolve) => {
        sender.on("receipt:update", (receipt: unknown) => {
          const value = z.object({ state: z.string() }).safeParse(receipt);
          if (value.success && value.data.state === "read") resolve(receipt);
        });
      });
      await expect(
        resumed.timeout(2000).emitWithAck("message:read", {
          chatId,
          lastReadId: secondAck.serverId,
        }),
      ).resolves.toMatchObject({ ok: true, lastReadId: secondAck.serverId });
      await expect(receiptEvent).resolves.toMatchObject({
        chatId,
        userId: second,
        state: "read",
        lastReadId: secondAck.serverId,
      });
      await expect(
        resumed.timeout(2000).emitWithAck("message:read", {
          chatId,
          lastReadId: delivered.id,
        }),
      ).resolves.toMatchObject({ ok: true, lastReadId: secondAck.serverId });
      expect(await unread()).toBe(0);
      await client
        .get(`/chats/${chatId}/messages`)
        .set("Authorization", "Bearer " + firstToken)
        .expect(200)
        .expect((response) => {
          expect(response.body).toMatchObject({
            receipts: [{ userId: second, lastReadId: secondAck.serverId }],
          });
        });

      const edit = {
        chatId,
        messageId: delivered.id,
        revision: 0,
        body: "corrected",
      };
      await expect(
        resumed.timeout(2000).emitWithAck("message:edit", edit),
      ).resolves.toEqual({ ok: false, code: "not_found" });
      await expect(
        resumed.timeout(2000).emitWithAck("message:delete", {
          chatId,
          messageId: delivered.id,
          revision: 0,
        }),
      ).resolves.toEqual({ ok: false, code: "not_found" });
      for (const body of ["  ", "😀".repeat(501)]) {
        await expect(
          sender.timeout(2000).emitWithAck("message:edit", { ...edit, body }),
        ).resolves.toEqual({ ok: false, code: "invalid_request" });
      }
      const revision = new Promise<unknown>((resolve) =>
        resumed.once("message:updated", resolve),
      );
      await expect(
        sender.timeout(2000).emitWithAck("message:edit", edit),
      ).resolves.toMatchObject({ ok: true, message: { revision: 1 } });
      await expect(revision).resolves.toMatchObject({
        id: delivered.id,
        body: "corrected",
        revision: 1,
        sequence: 1,
      });
      expect(await unread()).toBe(0);

      const groupResponse = await client
        .post("/chats")
        .set("Authorization", "Bearer " + firstToken)
        .send({
          type: "group",
          name: "Fixture group",
          participantNames: ["Shared"],
        })
        .expect(200);
      const groupId = z.object({ id: z.string() }).parse(groupResponse.body).id;
      await client
        .post(`/chats/${groupId}/members`)
        .set("Authorization", "Bearer " + secondToken)
        .send({ displayName: "Missing Name" })
        .expect(404, { status: "not_found" });
      await client
        .post(`/chats/${groupId}/members`)
        .set("Authorization", "Bearer " + firstToken)
        .send({ displayName: "Third" })
        .expect(200)
        .expect(({ body }) => {
          expect(body.memberProfiles).toEqual([
            { id: first, displayName: "Shared" },
            { id: second, displayName: "Shared" },
            { id: outsider, displayName: "Third" },
          ]);
        });

      const authorized = (token: string) => "Bearer " + token;
      const blockPath = `/chats/${chatId}/block`;
      const reportPath = `/chats/${chatId}/reports`;
      await client
        .post(blockPath)
        .set("Authorization", authorized(guest))
        .expect(401);
      await client
        .post(blockPath)
        .set("Authorization", authorized(outsiderToken))
        .expect(404);
      await client
        .post(`/chats/${groupId}/block`)
        .set("Authorization", authorized(firstToken))
        .expect(404);
      await client
        .post(blockPath)
        .set("Authorization", authorized(firstToken))
        .expect(200, {
          blocked: true,
          blockedByMe: true,
        });
      await client
        .get("/chats")
        .set("Authorization", authorized(secondToken))
        .expect(200)
        .expect(({ body }) => {
          const direct = body.chats.find(
            (chat: { id: string }) => chat.id === chatId,
          );
          expect(direct).toMatchObject({ blocked: true, blockedByMe: false });
          expect(direct).not.toHaveProperty("blockedBy");
        });
      await chatByName(secondToken, "Shared").expect(403, {
        status: "chat_unavailable",
      });
      await chatByName(firstToken, "Shared").expect(403, {
        status: "chat_unavailable",
      });
      await expect(
        sender.timeout(2000).emitWithAck("message:edit", {
          ...edit,
          revision: 1,
          body: "blocked",
        }),
      ).resolves.toEqual({ ok: false, code: "chat_unavailable" });
      const blockedMessage = {
        chatId,
        clientMsgId: "after-block",
        body: "blocked message",
      };
      for (const id of [first, second]) {
        const available = (await chats.memberships(id)).map(
          (chat) => chat.chatId,
        );
        expect(available).not.toContain(chatId);
        expect(available).toContain(groupId);
        const page = await chats.history(id, chatId, { limit: 10 });
        expect(page.blocked).toBe(true);
        expect(page.receipts).toEqual([]);
      }
      for (const socket of [sender, resumed]) {
        for (const [event, payload] of [
          ["presence:get", { chatId }],
          ["message:read", { chatId, lastReadId: secondAck.serverId }],
          [
            "message:delivered",
            { chatId, lastDeliveredId: secondAck.serverId },
          ],
        ] as const) {
          await expect(
            socket.timeout(2000).emitWithAck(event, payload),
          ).resolves.toEqual({ ok: false, code: "chat_unavailable" });
        }
        await expect(
          socket
            .timeout(2000)
            .emitWithAck("message:resume", { chatId, after: delivered.id }),
        ).resolves.toMatchObject({ ok: true, blocked: true, receipts: [] });
        await expect(
          socket.timeout(2000).emitWithAck("message:send", blockedMessage),
        ).resolves.toEqual({
          ok: false,
          code: "chat_unavailable",
        });
      }
      expect(await mongo.collection("messages").countDocuments()).toBe(2);
      await expect(
        sender.timeout(2000).emitWithAck("message:send", firstInput),
      ).resolves.toMatchObject({
        ok: true,
        serverId: delivered.id,
      });
      await client
        .get(`/chats/${chatId}/messages`)
        .set("Authorization", authorized(secondToken))
        .expect(200)
        .expect(({ body }) => {
          expect(
            body.messages.map((message: { id: string }) => message.id),
          ).toEqual([secondAck.serverId, delivered.id]);
        });

      await client
        .post(reportPath)
        .set("Authorization", authorized(guest))
        .send({ reason: "spam" })
        .expect(401);
      await client
        .post(reportPath)
        .set("Authorization", authorized(outsiderToken))
        .send({ reason: "spam" })
        .expect(404);
      await client
        .post(reportPath)
        .set("Authorization", authorized(secondToken))
        .send({ reason: "spam", reporterId: outsider })
        .expect(400);
      await client
        .post(`/chats/${groupId}/reports`)
        .set("Authorization", authorized(secondToken))
        .send({ reason: "spam", messageId: delivered.id })
        .expect(404);
      const submittedReport = await client
        .post(reportPath)
        .set("Authorization", authorized(secondToken))
        .send({
          reason: "harassment",
          messageId: delivered.id,
        })
        .expect(201);
      const reportId = z
        .object({ id: z.string() })
        .parse(submittedReport.body).id;
      const reports = mongo.collection("reports");
      const storedReport = await reports.findOne({
        _id: new mongoose.Types.ObjectId(reportId),
      });
      expect(storedReport).toMatchObject({
        chatId: new mongoose.Types.ObjectId(chatId),
        reporterId: new mongoose.Types.ObjectId(second),
        reason: "harassment",
        messageId: new mongoose.Types.ObjectId(delivered.id),
        createdAt: expect.any(Date),
      });
      expect(storedReport).not.toHaveProperty("body");
      expect(await reports.countDocuments()).toBe(1);
      const deletion = new Promise<unknown>((resolve) =>
        resumed.once("message:updated", resolve),
      );
      await expect(
        sender.timeout(2000).emitWithAck("message:delete", {
          chatId,
          messageId: delivered.id,
          revision: 1,
        }),
      ).resolves.toMatchObject({
        ok: true,
        message: { body: "Message deleted", revision: 2 },
      });
      await expect(deletion).resolves.toMatchObject({
        id: delivered.id,
        revision: 2,
        body: "Message deleted",
      });
      expect(
        (await chats.history(second, chatId, { limit: 10 })).receipts,
      ).toEqual([]);
      expect(await reports.findOne({ _id: storedReport!._id })).toEqual(
        storedReport,
      );
      await client
        .get(reportPath)
        .set("Authorization", authorized(secondToken))
        .expect(404);

      const added = await connect(outsiderToken);
      const groupLive = new Promise<unknown>((resolve) =>
        added.once("message:new", resolve),
      );
      const groupFirst = {
        chatId: groupId,
        clientMsgId: "group-one",
        body: "first in group",
      };
      await expect(
        sender.timeout(2000).emitWithAck("message:send", groupFirst),
      ).resolves.toMatchObject({ ok: true });
      await expect(groupLive).resolves.toMatchObject({ chatId: groupId });

      await client
        .delete(`/chats/${groupId}/members/${second}`)
        .set("Authorization", "Bearer " + firstToken)
        .expect(200);
      await client
        .get(`/chats/${groupId}/messages`)
        .set("Authorization", "Bearer " + secondToken)
        .expect(404);
      await expect(
        resumed.timeout(2000).emitWithAck("message:send", {
          chatId: groupId,
          clientMsgId: "removed",
          body: "unauthorized",
        }),
      ).resolves.toEqual({ ok: false, code: "not_found" });

      const afterRemoval: unknown[] = [];
      resumed.on("message:new", (message: unknown) =>
        afterRemoval.push(message),
      );
      const stillMember = new Promise<unknown>((resolve) =>
        added.once("message:new", resolve),
      );
      await expect(
        sender.timeout(2000).emitWithAck("message:send", {
          chatId: groupId,
          clientMsgId: "group-two",
          body: "after removal",
        }),
      ).resolves.toMatchObject({ ok: true });
      await expect(stillMember).resolves.toMatchObject({ chatId: groupId });
      await client
        .post(blockPath)
        .set("Authorization", authorized(secondToken))
        .expect(200, {
          blocked: true,
          blockedByMe: true,
        });
      await client
        .delete(blockPath)
        .set("Authorization", authorized(firstToken))
        .expect(200, {
          blocked: true,
          blockedByMe: false,
        });
      await expect(
        sender.timeout(2000).emitWithAck("message:send", blockedMessage),
      ).resolves.toEqual({
        ok: false,
        code: "chat_unavailable",
      });
      await client
        .delete(blockPath)
        .set("Authorization", authorized(secondToken))
        .expect(200, {
          blocked: false,
          blockedByMe: false,
        });
      const restored = await chats.history(second, chatId, { limit: 10 });
      expect(restored.receipts).toMatchObject([
        { userId: second, lastReadId: secondAck.serverId },
      ]);
      expect(restored.mutationCount).toBeGreaterThanOrEqual(2);
      await expect(
        sender.timeout(2000).emitWithAck("presence:get", { chatId }),
      ).resolves.toMatchObject({
        ok: true,
        mutationCount: restored.mutationCount,
      });
      const barrier = new Promise<unknown>((resolve) =>
        resumed.once("message:new", resolve),
      );
      await expect(
        sender.timeout(2000).emitWithAck("message:send", {
          chatId,
          clientMsgId: "still-direct",
          body: "still allowed in direct chat",
        }),
      ).resolves.toMatchObject({ ok: true });
      await expect(barrier).resolves.toMatchObject({ chatId });
      expect(afterRemoval).toEqual([expect.objectContaining({ chatId })]);
    } finally {
      sockets.forEach((socket) => socket.disconnect());
      await gateway.close();
      await redis.close();
      await mongo.dropDatabase();
      await mongo.destroy();
    }
  },
);
