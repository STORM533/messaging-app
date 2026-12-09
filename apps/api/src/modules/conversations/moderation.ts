import mongoose from "mongoose";
import { ChatStoreError } from "./chat-store-error.js";
import {
  durableTransaction,
  type ChatModels,
  type reportReasons,
} from "./chat-models.js";

export function createModeration({
  connection,
  chats,
  messages,
  reports,
  ensureWriteIndexes,
}: ChatModels) {
  async function setBlocked(userId: string, chatId: string, blocked: boolean) {
    await ensureWriteIndexes();
    const member = new mongoose.Types.ObjectId(userId);
    const chat = await chats
      .findOneAndUpdate(
        { _id: chatId, type: "direct", members: member },
        blocked
          ? { $addToSet: { blockedBy: member } }
          : { $pull: { blockedBy: member } },
        { returnDocument: "before", writeConcern: { w: "majority" } },
      )
      .select("members blockedBy")
      .lean()
      .exec();
    if (!chat) throw new ChatStoreError("not_found");
    const previous = chat.blockedBy ?? [];
    return {
      state: {
        blocked: blocked || previous.some((id) => !id.equals(member)),
        blockedByMe: blocked,
      },
      changed: previous.some((id) => id.equals(member)) !== blocked,
      memberIds: chat.members.map((id) => id.toHexString()),
    };
  }

  async function report(
    userId: string,
    chatId: string,
    reason: (typeof reportReasons)[number],
    messageId?: string,
  ) {
    await ensureWriteIndexes();
    return connection.transaction(async (session) => {
      if (
        !(await chats.exists({ _id: chatId, members: userId }).session(session))
      ) {
        throw new ChatStoreError("not_found");
      }
      if (
        messageId &&
        !(await messages.exists({ _id: messageId, chatId }).session(session))
      ) {
        throw new ChatStoreError("not_found");
      }
      const saved = await new reports({
        chatId,
        reporterId: userId,
        reason,
        messageId,
        createdAt: new Date(),
      }).save({ session });
      return { id: saved._id.toHexString() };
    }, durableTransaction);
  }

  return { setBlocked, report };
}
