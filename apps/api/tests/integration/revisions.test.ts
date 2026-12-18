import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import mongoose from "mongoose";
import { createChatStore } from "../../src/modules/conversations/chat-store.js";
import { createPresence } from "../../src/modules/presence/presence.js";
import { connectTestMongo, connectTestRedis } from "../helpers/datastores.js";

const mongoUrl = process.env.TEST_CHAT_MONGODB_URI;
const redisUrl = process.env.TEST_OIDC_REDIS_URL;

it.runIf(Boolean(redisUrl))(
  "expires a device without a disconnect handler or heartbeat",
  async () => {
    if (!redisUrl) throw Error("Missing test Redis");
    const redis = await connectTestRedis(redisUrl);
    const id = randomUUID();
    try {
      const presence = createPresence(redis);
      await presence.touch(id, "lost-replica");
      const ttl = await redis.pTTL("presence:" + id);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(30_000);
      await delay(ttl + 20);
      expect((await presence.read(id)).online).toBe(false);
      expect(await redis.exists("presence:" + id)).toBe(0);
    } finally {
      await redis.close();
    }
  },
  40_000,
);

it.runIf(Boolean(mongoUrl))(
  "serializes edits and deletions without disturbing pagination or membership",
  async () => {
    if (!mongoUrl) throw Error("Missing test MongoDB");
    const db = await connectTestMongo(mongoUrl, "chat_revisions_");
    try {
      const chats = createChatStore(db);
      const people = Array.from({ length: 51 }, (_, i) => ({
        _id: new mongoose.Types.ObjectId(),
        subject: "member-" + i,
        issuer: "https://accounts.google.com",
        displayName: "Member " + i,
      }));
      await db.collection("users").insertMany(people);
      const ids = people.map((p) => p._id.toHexString());
      const author = ids[0]!;
      const peer = ids[1]!;
      const group = await chats.createGroup(
        author,
        "Full group",
        ids.slice(1, 50),
      );
      expect(group.members).toHaveLength(50);
      await expect(
        chats.addMember(author, group.id, ids[50]!),
      ).rejects.toMatchObject({ code: "group_full" });
      const { message: groupPost } = await chats.send(peer, {
        chatId: group.id,
        body: "Before removal",
        clientMsgId: "before",
      });
      await chats.removeMember(author, group.id, peer);
      await expect(
        chats.revise(peer, {
          chatId: group.id,
          messageId: groupPost.id,
          revision: 0,
        }),
      ).rejects.toMatchObject({ code: "not_found" });
      expect(
        (await chats.addMember(author, group.id, ids[50]!)).members,
      ).toHaveLength(50);

      const { id: chatId } = await chats.createDirect(author, peer);
      const input = { chatId, clientMsgId: "original", body: "original body" };
      const { message: first } = await chats.send(author, input);
      const { message: second } = await chats.send(author, {
        ...input,
        clientMsgId: "second",
      });
      const target = { chatId, messageId: first.id, revision: 0 };
      const old = { _id: new mongoose.Types.ObjectId(first.id) };
      expect(await db.collection("messages").findOne(old)).not.toHaveProperty(
        "revision",
      );
      const attempts = await Promise.allSettled(
        ["left", "right"].map((body) =>
          chats.revise(author, { ...target, body }),
        ),
      );
      expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
      expect(attempts.find((a) => a.status === "rejected")).toMatchObject({
        reason: { code: "revision_conflict" },
      });
      const history = await chats.history(peer, chatId, {
        before: second.id,
        limit: 1,
      });
      expect(history.messages).toMatchObject([
        { id: first.id, revision: 1, editedAt: expect.any(Date), sequence: 1 },
      ]);
      const body = history.messages[0]!.body;
      expect((await chats.revise(author, { ...target, body })).changed).toBe(
        false,
      );
      expect((await chats.list(peer))[0]!.unreadCount).toBe(2);
      await db.collection("messages").updateOne(old, {
        $set: { createdAt: new Date(Date.now() - 900_000) },
      });
      await expect(
        chats.revise(author, { ...target, revision: 1, body: "late" }),
      ).rejects.toMatchObject({ code: "edit_expired" });
      await chats.setBlocked(peer, chatId, true);
      const deletion = { ...target, revision: 1 };
      expect((await chats.revise(author, deletion)).message).toMatchObject({
        body: "Message deleted",
        revision: 2,
        deletedAt: expect.any(Date),
      });
      expect((await chats.revise(author, deletion)).changed).toBe(false);
      expect((await chats.list(peer))[0]!.unreadCount).toBe(1);
      await chats.setBlocked(peer, chatId, false);
      await expect(
        chats.revise(author, { ...target, revision: 2, body: "restore" }),
      ).rejects.toMatchObject({ code: "revision_conflict" });
      expect(await chats.send(author, input)).toMatchObject({
        inserted: false,
        message: { id: first.id, body: "Message deleted" },
      });
      const stored = await db.collection("messages").findOne(old);
      expect(stored?.body).toBe("Message deleted");
      expect(
        (await chats.history(peer, chatId, { after: first.id, limit: 10 }))
          .messages,
      ).toMatchObject([{ id: second.id, sequence: 2 }]);
    } finally {
      await db.dropDatabase();
      await db.destroy();
    }
  },
  15_000,
);
