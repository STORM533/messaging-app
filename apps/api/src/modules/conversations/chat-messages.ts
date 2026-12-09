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
      .select("members")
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
      receipts: await receipts.snapshot(chatId, chat.members),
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
          .exists({ _id: chatId, members: userId })
          .session(session);
        if (!chat) throw new ChatStoreError("not_found");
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
          existing.body === body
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

  return { history, recordReceipt, send };
}
