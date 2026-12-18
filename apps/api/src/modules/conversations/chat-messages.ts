import mongoose from "mongoose";
import type { SendMessageInput } from "../messages/message-input.js";
import { ChatStoreError } from "./chat-store-error.js";
import {
  durableTransaction,
  type StoredMessage,
  type ChatModels,
} from "./chat-models.js";
import type { ReceiptState } from "./receipts.js";

export interface HistoryOptions {
  before?: string;
  after?: string;
  limit: number;
}

function messageSummary(message: StoredMessage) {
  return {
    id: message._id.toHexString(),
    chatId: message.chatId.toHexString(),
    senderId: message.senderId.toHexString(),
    sequence: message.sequence,
    body: message.body,
    revision: message.revision ?? 0,
    ...(message.editedAt && { editedAt: message.editedAt }),
    ...(message.deletedAt && { deletedAt: message.deletedAt }),
    clientMsgId: message.clientMsgId,
    createdAt: message.createdAt,
  };
}

async function retryDuplicate<Result>(write: () => Promise<Result>) {
  try {
    return await write();
  } catch (error) {
    if (
      error instanceof mongoose.mongo.MongoServerError &&
      error.code === 11000
    ) {
      return write();
    }
    throw error;
  }
}

export function createChatMessages({
  connection,
  chats,
  messages,
  receipts,
  ensureWriteIndexes,
}: ChatModels) {
  async function history(
    userId: string,
    chatId: string,
    options: HistoryOptions,
  ) {
    const chat = await chats
      .findOne({ _id: chatId, members: userId })
      .select("members blockedBy mutationCount")
      .lean()
      .exec();
    if (!chat) throw new ChatStoreError("not_found");
    if (options.before && options.after)
      throw new ChatStoreError("invalid_cursor");

    const cursorId = options.before ?? options.after;
    const cursor = cursorId
      ? await messages
          .findOne({ _id: cursorId, chatId })
          .select("sequence")
          .lean()
          .exec()
      : undefined;
    if (cursorId && !cursor) throw new ChatStoreError("invalid_cursor");

    const result = await messages
      .find({
        chatId,
        ...(cursor && {
          sequence: options.after
            ? { $gt: cursor.sequence }
            : { $lt: cursor.sequence },
        }),
      })
      .sort({ sequence: options.after ? 1 : -1 })
      .limit(options.limit + 1)
      .lean()
      .exec();
    return {
      messages: result.slice(0, options.limit).map(messageSummary),
      mutationCount: chat.mutationCount ?? 0,
      blocked: !!chat.blockedBy?.length,
      receipts: chat.blockedBy?.length
        ? []
        : await receipts.snapshot(chatId, chat.members),
      nextCursor:
        result.length > options.limit
          ? result[options.limit - 1]?._id.toHexString()
          : null,
    };
  }

  async function recordReceipt(
    userId: string,
    chatId: string,
    messageId: string,
    state: ReceiptState,
  ) {
    await ensureWriteIndexes();
    return retryDuplicate(() =>
      connection.transaction(async (session) => {
        const chat = await chats
          .findOne({ _id: chatId, members: userId })
          .select("blockedBy")
          .session(session)
          .lean()
          .exec();
        if (!chat) throw new ChatStoreError("not_found");
        if (chat.blockedBy?.length)
          throw new ChatStoreError("chat_unavailable");
        const message = await messages
          .findOne({ _id: messageId, chatId })
          .select("sequence")
          .session(session)
          .lean()
          .exec();
        if (!message) throw new ChatStoreError("invalid_cursor");
        return receipts.record(userId, chatId, message, state, session);
      }, durableTransaction),
    );
  }

  async function send(userId: string, input: SendMessageInput) {
    await ensureWriteIndexes();
    const { chatId, clientMsgId, body } = input;
    const membership = { _id: chatId, members: userId };

    return retryDuplicate(() =>
      connection.transaction(async (session) => {
        const chat = await chats
          .findOne(membership)
          .select("blockedBy")
          .session(session)
          .lean()
          .exec();
        if (!chat) throw new ChatStoreError("not_found");

        const existing = await messages
          .findOne({ chatId, clientMsgId })
          .session(session)
          .lean()
          .exec();
        if (
          existing?.senderId.toHexString() === userId &&
          (existing.body === body || (existing.revision ?? 0) > 0)
        ) {
          return { message: messageSummary(existing), inserted: false };
        }
        if (chat.blockedBy?.length)
          throw new ChatStoreError("chat_unavailable");
        if (existing) throw new ChatStoreError("message_id_conflict");

        const now = new Date();
        const updated = await chats
          .findOneAndUpdate(
            // The sequence update and block mutations serialize on the same chat.
            { ...membership, "blockedBy.0": { $exists: false } },
            { $inc: { lastSequence: 1 }, $max: { lastMessageAt: now } },
            { session, returnDocument: "after" },
          )
          .select("lastSequence")
          .lean()
          .exec();
        if (!updated) throw new ChatStoreError("chat_unavailable");

        const message = await new messages({
          chatId,
          senderId: userId,
          sequence: updated.lastSequence,
          body,
          clientMsgId,
          createdAt: now,
        }).save({ session });

        return { message: messageSummary(message), inserted: true };
      }, durableTransaction),
    );
  }

  async function revise(
    userId: string,
    input: {
      chatId: string;
      messageId: string;
      revision: number;
      body?: string;
    },
  ) {
    const { chatId, messageId, revision, body } = input;
    await ensureWriteIndexes();
    return connection.transaction(async (session) => {
      // A real write to the parent serializes this check with blocks and removals.
      // A read-only snapshot of membership could authorize a concurrent removal.
      const chat = await chats
        .findOneAndUpdate(
          { _id: chatId, members: userId },
          { $inc: { mutationCount: 1 } },
          { session },
        )
        .select("blockedBy")
        .lean()
        .exec();
      if (!chat) throw new ChatStoreError("not_found");
      const message = await messages
        .findOne({
          _id: messageId,
          chatId,
          senderId: userId,
        })
        .session(session)
        .exec();
      if (!message) throw new ChatStoreError("not_found");
      const current = message.revision ?? 0;
      if (body !== undefined && chat.blockedBy?.length)
        throw new ChatStoreError("chat_unavailable");

      // A lost acknowledgement can be retried without repeating the change.
      if (
        (body === undefined && message.deletedAt) ||
        (body !== undefined &&
          !message.deletedAt &&
          current === revision + 1 &&
          message.body === body)
      )
        return { message: messageSummary(message), changed: false };
      if (message.deletedAt || current !== revision)
        throw new ChatStoreError("revision_conflict");

      const now = new Date();
      if (body === undefined) {
        message.body = "Message deleted";
        message.deletedAt = now;
      } else {
        if (now.getTime() >= message.createdAt.getTime() + 15 * 60_000)
          throw new ChatStoreError("edit_expired");
        message.body = body;
        message.editedAt = now;
      }
      message.revision = current + 1;
      await message.save({ session });
      return { message: messageSummary(message), changed: true };
    }, durableTransaction);
  }

  return { history, recordReceipt, send, revise };
}
