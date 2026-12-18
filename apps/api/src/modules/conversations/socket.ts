import type { Namespace, Server } from "socket.io";
import type { RedisClientType } from "redis";
import { z } from "zod";
import type { Drain } from "../../infrastructure/drain.js";
import type { Metrics } from "../../infrastructure/metrics.js";
import {
  limitConnectError,
  type RateLimits,
} from "../../infrastructure/rate-limits.js";
import type { AppTokens } from "../auth/tokens.js";
import {
  objectId,
  messageBody,
  sendMessageInput,
} from "../messages/message-input.js";
import { createPresence } from "../presence/presence.js";
import { ChatStoreError, type ChatStore } from "./chat-store.js";
import type { ReceiptState } from "./receipts.js";

const handshake = z.object({ token: z.string().min(1).max(4096) });
const resumeInput = z.strictObject({
  chatId: objectId,
  after: objectId,
  limit: z.int().min(1).max(100).default(50),
});

const deletion = z.strictObject({
  chatId: objectId,
  messageId: objectId,
  revision: z.int().nonnegative(),
});
const edit = deletion.extend({
  body: messageBody.refine((value) => value.trim().length > 0),
});

const chatInput = z.strictObject({ chatId: objectId });

const deliveredInput = z.strictObject({
  chatId: objectId,
  lastDeliveredId: objectId,
});
const readInput = z.strictObject({ chatId: objectId, lastReadId: objectId });

interface SocketData {
  userId: string;
  expiresAt: number;
}

interface Failure {
  ok: false;
  code: string;
  retryAfter?: number;
}

type PayloadListener<T> = (
  input: unknown,
  reply?: (response: T | Failure) => void,
) => void;
type Page = Awaited<ReturnType<ChatStore["history"]>>;
type Message = Awaited<ReturnType<ChatStore["send"]>>["message"];
type Receipt = Omit<Awaited<ReturnType<ChatStore["recordReceipt"]>>, "changed">;

interface PresenceState {
  userId: string;
  state: "online" | "offline";
}

interface MessageAck {
  clientMsgId: string;
  serverId: string;
  createdAt: Date;
}

interface ClientEvents {
  "message:edit": PayloadListener<{ ok: true; message: Message }>;
  "message:delete": PayloadListener<{ ok: true; message: Message }>;
  "message:send": PayloadListener<MessageAck & { ok: true }>;
  "message:resume": PayloadListener<Page & { ok: true }>;
  "message:delivered": PayloadListener<Receipt & { ok: true }>;
  "message:read": PayloadListener<Receipt & { ok: true }>;
  "presence:get": PayloadListener<{ ok: true; members: PresenceState[] }>;
  "typing:start": PayloadListener<{ ok: true }>;
  "typing:stop": PayloadListener<{ ok: true }>;
}

interface ServerEvents {
  "chat:availability": (event: { chatId: string }) => void;
  "message:ack": (ack: MessageAck) => void;
  "message:new": (message: Message) => void;
  "message:updated": (message: Message) => void;
  "receipt:update": (receipt: Receipt) => void;
  "presence:update": (presence: PresenceState & { chatId: string }) => void;
  "typing:update": (typing: {
    chatId: string;
    userId: string;
    state: "start" | "stop";
  }) => void;
  error: (failure: Failure) => void;
}

function failure(error: unknown): Failure {
  return {
    ok: false,
    code: error instanceof ChatStoreError ? error.code : "unavailable",
  };
}

function deliveryRoom(userId: string) {
  return `user:${userId}`;
}

export function notifyChatAvailability(
  io: Server,
  chatId: string,
  memberIds: string[],
) {
  io.of("/chat")
    .to(memberIds.map(deliveryRoom))
    .emit("chat:availability", { chatId });
}

export function attachChatSocket(
  io: Server,
  chats: ChatStore,
  tokens: AppTokens,
  redis: Pick<RedisClientType, "eval">,
  drain?: Drain,
  limits?: RateLimits,
  metrics?: Pick<
    Metrics,
    "messageStored" | "startDelivery" | "socketAuthFailure"
  >,
) {
  const presence = createPresence(redis);
  // Each namespace defines its own event contract on the shared transport.
  const namespace = io.of("/chat") as unknown as Namespace<
    ClientEvents,
    ServerEvents,
    Record<string, never>,
    SocketData
  >;
  namespace.use(async (socket, next) => {
    try {
      if (drain?.isDraining()) {
        next(new Error("unavailable"));
        return;
      }
      const host = limits?.ip(
        socket.handshake.address,
        socket.handshake.headers["x-real-ip"],
      );
      const ipLimit = host && (await limits?.check(host));
      if (ipLimit) {
        next(limitConnectError(ipLimit));
        return;
      }
      const input = handshake.safeParse(socket.handshake.auth);
      const user = input.success
        ? await tokens.readAccess(input.data.token)
        : undefined;
      if (!user) {
        metrics?.socketAuthFailure("socket_credential");
        next(new Error("unauthorized"));
        return;
      }
      const identityLimit = await limits?.check(["user", user.userId]);
      if (identityLimit) {
        next(limitConnectError(identityLimit));
        return;
      }
      socket.data = { userId: user.userId, expiresAt: user.expiresAt };
      next();
    } catch {
      next(new Error("unavailable"));
    }
  });

  namespace.on("connection", (socket) => {
    const { userId, expiresAt } = socket.data;
    const host = limits?.ip(
      socket.handshake.address,
      socket.handshake.headers["x-real-ip"],
    );
    const expiry = setTimeout(
      () => socket.disconnect(),
      Math.max(0, expiresAt - Date.now()),
    );
    async function updatePresence(action: "touch" | "leave") {
      const state = await presence[action](userId, socket.id);
      if (!state.changed) return;
      const memberships = await chats.memberships(userId);
      for (const { chatId, memberIds } of memberships) {
        namespace.to(memberIds.map(deliveryRoom)).emit("presence:update", {
          chatId,
          userId,
          state: state.online ? "online" : "offline",
        });
      }
    }

    function onPacket(packet: { type: string }) {
      if (packet.type === "pong" && socket.connected) {
        void updatePresence("touch").catch(() => {});
      }
    }

    socket.conn.on("packet", onPacket);
    socket.once("disconnect", () => {
      clearTimeout(expiry);
      socket.conn.off("packet", onPacket);
      const cleanup = updatePresence("leave").catch(() => {});
      drain?.trackCleanup(cleanup);
    });
    socket.use((_event, next) => {
      if (Date.now() >= expiresAt) {
        metrics?.socketAuthFailure("socket_expired");
        next(new Error("unauthorized"));
        socket.disconnect();
        return;
      }
      next();
    });
    socket.on("error", () => {});

    Promise.resolve(socket.join(deliveryRoom(userId))).then(
      () => {
        if (socket.connected) void updatePresence("touch").catch(() => {});
      },
      () => {
        socket.disconnect();
      },
    );

    function report(
      reply: ((response: Failure) => void) | undefined,
      error: Failure,
    ) {
      if (typeof reply === "function") reply(error);
      else socket.emit("error", error);
    }

    function track<Result>(
      listener: PayloadListener<Result>,
    ): PayloadListener<Result> {
      return async (payload, reply) => {
        const finish = drain?.enter();
        if (drain && !finish) {
          report(reply, { ok: false, code: "unavailable" });
          return;
        }
        try {
          const rejection =
            host &&
            (await limits?.check(
              host,
              ["user", userId],
              ["socket", socket.id],
            ));
          if (rejection) {
            report(reply, { ok: false, ...rejection });
            return;
          }
          if (!socket.connected || Date.now() >= expiresAt) {
            if (Date.now() >= expiresAt)
              metrics?.socketAuthFailure("socket_expired");
            report(reply, { ok: false, code: "unauthorized" });
            return;
          }
          await listener(payload, reply);
        } finally {
          finish?.();
        }
      };
    }

    socket.on(
      "presence:get",
      track(async (payload, reply) => {
        const input = chatInput.safeParse(payload);
        if (!input.success || typeof reply !== "function") {
          report(reply, { ok: false, code: "invalid_request" });
          return;
        }
        try {
          const members = await chats.memberIds(userId, input.data.chatId);
          if (!members.length) {
            reply({ ok: false, code: "not_found" });
            return;
          }
          const states = await Promise.all(
            members.map(async (id): Promise<PresenceState> => ({
              userId: id,
              state: (await presence.read(id)).online ? "online" : "offline",
            })),
          );
          reply({ ok: true, members: states });
        } catch (error) {
          reply(failure(error));
        }
      }),
    );

    function typing(state: "start" | "stop"): PayloadListener<{ ok: true }> {
      return async (payload, reply) => {
        const input = chatInput.safeParse(payload);
        if (!input.success) {
          report(reply, { ok: false, code: "invalid_request" });
          return;
        }
        const { chatId } = input.data;
        try {
          const members = await chats.memberIds(userId, chatId, true);
          if (!members.length) {
            report(reply, { ok: false, code: "not_found" });
            return;
          }
          socket.to(members.map(deliveryRoom)).emit("typing:update", {
            chatId,
            userId,
            state,
          });
          if (typeof reply === "function") reply({ ok: true });
        } catch (error) {
          report(reply, failure(error));
        }
      };
    }

    socket.on("typing:start", track(typing("start")));
    socket.on("typing:stop", track(typing("stop")));

    socket.on(
      "message:send",
      track(async (payload, reply) => {
        const input = sendMessageInput.safeParse(payload);
        if (!input.success) {
          report(reply, { ok: false, code: "invalid_request" });
          return;
        }

        const finishDelivery = metrics?.startDelivery("chat");
        let result: Awaited<ReturnType<ChatStore["send"]>>;
        try {
          result = await chats.send(userId, input.data);
        } catch (error) {
          report(reply, failure(error));
          return;
        }

        const { message, inserted } = result;
        if (inserted) metrics?.messageStored("chat");
        const ack = {
          clientMsgId: message.clientMsgId,
          serverId: message.id,
          createdAt: message.createdAt,
        };
        socket.emit("message:ack", ack);
        if (typeof reply === "function") reply({ ok: true, ...ack });
        if (!inserted) return;

        try {
          const memberIds = await chats.memberIds(userId, message.chatId);
          if (memberIds.length) {
            namespace
              .to(memberIds.map(deliveryRoom))
              .emit("message:new", message);
            finishDelivery?.();
          }
        } catch {
          socket.emit("error", { ok: false, code: "delivery_unavailable" });
        }
      }),
    );

    function revise(
      schema: typeof edit | typeof deletion,
    ): PayloadListener<{ ok: true; message: Message }> {
      return async (payload, reply) => {
        const input = schema.safeParse(payload);
        if (!input.success) {
          report(reply, { ok: false, code: "invalid_request" });
          return;
        }
        let result: Awaited<ReturnType<ChatStore["revise"]>>;
        try {
          result = await chats.revise(userId, input.data);
        } catch (error) {
          report(reply, failure(error));
          return;
        }
        const { message, changed } = result;
        if (typeof reply === "function") reply({ ok: true, message });
        if (!changed) return;
        try {
          const members = await chats.memberIds(userId, message.chatId);
          if (members.length)
            namespace
              .to(members.map(deliveryRoom))
              .emit("message:updated", message);
        } catch {
          socket.emit("error", { ok: false, code: "delivery_unavailable" });
        }
      };
    }

    socket.on("message:edit", track(revise(edit)));
    socket.on("message:delete", track(revise(deletion)));

    async function advanceReceipt(
      chatId: string,
      messageId: string,
      state: ReceiptState,
      reply?: (response: (Receipt & { ok: true }) | Failure) => void,
    ) {
      let result: Awaited<ReturnType<ChatStore["recordReceipt"]>>;
      try {
        result = await chats.recordReceipt(userId, chatId, messageId, state);
      } catch (error) {
        report(reply, failure(error));
        return;
      }
      const { changed, ...receipt } = result;
      if (typeof reply === "function") reply({ ok: true, ...receipt });
      if (!changed) return;
      try {
        const members = await chats.memberIds(userId, chatId);
        if (members.length)
          namespace
            .to(members.map(deliveryRoom))
            .emit("receipt:update", receipt);
      } catch {
        socket.emit("error", { ok: false, code: "delivery_unavailable" });
      }
    }

    socket.on(
      "message:delivered",
      track(async (payload, reply) => {
        const input = deliveredInput.safeParse(payload);
        if (!input.success) {
          report(reply, { ok: false, code: "invalid_request" });
          return;
        }
        await advanceReceipt(
          input.data.chatId,
          input.data.lastDeliveredId,
          "delivered",
          reply,
        );
      }),
    );

    socket.on(
      "message:read",
      track(async (payload, reply) => {
        const input = readInput.safeParse(payload);
        if (!input.success) {
          report(reply, { ok: false, code: "invalid_request" });
          return;
        }
        await advanceReceipt(
          input.data.chatId,
          input.data.lastReadId,
          "read",
          reply,
        );
      }),
    );

    socket.on(
      "message:resume",
      track(async (payload, reply) => {
        const input = resumeInput.safeParse(payload);
        if (!input.success || typeof reply !== "function") {
          report(reply, { ok: false, code: "invalid_request" });
          return;
        }
        const { chatId, after, limit } = input.data;
        try {
          const page = await chats.history(userId, chatId, { after, limit });
          reply({ ok: true, ...page });
        } catch (error) {
          reply(failure(error));
        }
      }),
    );
  });

  return io;
}
