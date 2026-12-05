import type { Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import { z } from "zod";
import type { AppTokens } from "../auth/tokens.js";
import { objectId, sendMessageInput } from "../messages/message-input.js";
import type { ReceiptState } from "../messages/receipts.js";
import { ChatStoreError, type ChatStore } from "./chat-store.js";

const handshake = z.object({ token: z.string().min(1).max(4096) });
const resumeInput = z.strictObject({
  chatId: objectId,
  after: objectId,
  limit: z.int().min(1).max(100).default(50),
});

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
}

type PayloadListener<T> = (
  input: unknown,
  reply?: (response: T | Failure) => void,
) => void;
type Page = Awaited<ReturnType<ChatStore["history"]>>;
type Message = Awaited<ReturnType<ChatStore["send"]>>["message"];
type Receipt = Omit<Awaited<ReturnType<ChatStore["recordReceipt"]>>, "changed">;

interface MessageAck {
  clientMsgId: string;
  serverId: string;
  createdAt: Date;
}

interface ClientEvents {
  "message:send": PayloadListener<MessageAck & { ok: true }>;
  "message:resume": PayloadListener<Page & { ok: true }>;
  "message:delivered": PayloadListener<Receipt & { ok: true }>;
  "message:read": PayloadListener<Receipt & { ok: true }>;
}

interface ServerEvents {
  "message:ack": (ack: MessageAck) => void;
  "message:new": (message: Message) => void;
  "receipt:update": (receipt: Receipt) => void;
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

export function attachChatSocket(
  server: HttpServer,
  chats: ChatStore,
  tokens: AppTokens,
  trustedOrigin: string,
) {
  const io = new Server<
    ClientEvents,
    ServerEvents,
    Record<string, never>,
    SocketData
  >(server, {
    serveClient: false,
    transports: ["websocket"],
    maxHttpBufferSize: 16 * 1024,
    allowRequest: (request, done) =>
      done(null, request.headers.origin === trustedOrigin),
  });

  const namespace = io.of("/chat");
  namespace.use(async (socket, next) => {
    try {
      const input = handshake.safeParse(socket.handshake.auth);
      const user = input.success
        ? await tokens.readAccess(input.data.token)
        : undefined;
      if (!user) {
        next(new Error("unauthorized"));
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
    const expiry = setTimeout(
      () => socket.disconnect(true),
      Math.max(0, expiresAt - Date.now()),
    );
    socket.once("disconnect", () => clearTimeout(expiry));
    socket.use((_event, next) => {
      if (Date.now() >= expiresAt) {
        next(new Error("unauthorized"));
        socket.disconnect(true);
        return;
      }
      next();
    });
    socket.on("error", () => {});

    Promise.resolve(socket.join(deliveryRoom(userId))).catch(() =>
      socket.disconnect(true),
    );

    function report(
      reply: ((response: Failure) => void) | undefined,
      error: Failure,
    ) {
      if (typeof reply === "function") reply(error);
      else socket.emit("error", error);
    }

    socket.on("message:send", async (payload, reply) => {
      const input = sendMessageInput.safeParse(payload);
      if (!input.success) {
        report(reply, { ok: false, code: "invalid_request" });
        return;
      }

      let result: Awaited<ReturnType<ChatStore["send"]>>;
      try {
        result = await chats.send(userId, input.data);
      } catch (error) {
        report(reply, failure(error));
        return;
      }

      const { message, inserted } = result;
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
        }
      } catch {
        socket.emit("error", { ok: false, code: "delivery_unavailable" });
      }
    });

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

    socket.on("message:delivered", async (payload, reply) => {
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
    });

    socket.on("message:read", async (payload, reply) => {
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
    });

    socket.on("message:resume", async (payload, reply) => {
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
    });
  });

  return io;
}
