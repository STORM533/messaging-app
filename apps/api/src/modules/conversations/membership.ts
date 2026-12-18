import mongoose from "mongoose";
import { createGoogleUsers } from "../auth/users.js";
import { ChatStoreError } from "./chat-store-error.js";
import type { ChatModels, StoredChat } from "./chat-models.js";

export const maxChatMembers = 50;

export type Recipient = string | { displayName: string };

function blockState(chat: Pick<StoredChat, "blockedBy">, userId: string) {
  const blockers = chat.blockedBy ?? [];
  return {
    blocked: blockers.length > 0,
    blockedByMe: blockers.some((member) => member.equals(userId)),
  };
}

function chatSummary(
  chat: StoredChat,
  names: Map<string, string | null>,
  userId: string,
) {
  const members = chat.members.map((id) => id.toHexString());
  return {
    id: chat._id.toHexString(),
    type: chat.type,
    ...blockState(chat, userId),
    name: chat.name ?? null,
    members,
    memberProfiles: members.map((id) => ({
      id,
      displayName: names.get(id) ?? null,
    })),
    createdBy: chat.createdBy.toHexString(),
    createdAt: chat.createdAt,
    lastMessageAt: chat.lastMessageAt,
  };
}

export function createMembership({
  connection,
  chats,
  messages,
  receipts,
  ensureWriteIndexes,
}: ChatModels) {
  const users = createGoogleUsers(connection);

  async function requireUsers(memberIds: string[]) {
    const names = await users.memberNames(memberIds);
    if (names.size !== memberIds.length) throw new ChatStoreError("not_found");
    return names;
  }

  async function recipientId(userId: string, recipient: Recipient) {
    if (typeof recipient === "string") return recipient;
    const [id, duplicate] = await users.findRecipients(
      userId,
      recipient.displayName,
    );
    if (!id) throw new ChatStoreError("recipient_not_found");
    if (duplicate) throw new ChatStoreError("ambiguous_name");
    return id;
  }

  async function createDirect(userId: string, recipient: Recipient) {
    const participantId = await recipientId(userId, recipient);
    if (userId === participantId) throw new ChatStoreError("invalid_chat");
    await ensureWriteIndexes();
    const memberIds = [userId, participantId].sort();
    const directKey = memberIds.join(":");
    const names = await requireUsers(memberIds);
    const match = { type: "direct" as const, directKey };
    const chat = await chats
      .findOneAndUpdate(
        match,
        {
          $setOnInsert: {
            type: "direct",
            members: memberIds,
            createdBy: userId,
            createdAt: new Date(),
            lastSequence: 0,
          },
        },
        { upsert: true, returnDocument: "after" },
      )
      .lean()
      .exec()
      .catch((error: unknown) => {
        if (
          error instanceof mongoose.mongo.MongoServerError &&
          error.code === 11000
        ) {
          return chats.findOne(match).lean().exec();
        }
        throw error;
      });
    if (!chat) throw new Error("Direct chat could not be saved");
    if (chat.blockedBy?.length) throw new ChatStoreError("chat_unavailable");
    return chatSummary(chat, names, userId);
  }

  async function createGroup(
    userId: string,
    name: string,
    participants: Recipient[],
  ) {
    const participantIds = await Promise.all(
      participants.map((recipient) => recipientId(userId, recipient)),
    );
    const memberIds = [...new Set([userId, ...participantIds])];
    if (memberIds.length < 2 || memberIds.length > maxChatMembers) {
      throw new ChatStoreError("invalid_chat");
    }
    await ensureWriteIndexes();
    const names = await requireUsers(memberIds);
    const chat = await chats.create({
      type: "group",
      name,
      members: memberIds,
      createdBy: userId,
      createdAt: new Date(),
      lastSequence: 0,
    });
    return chatSummary(chat, names, userId);
  }

  async function addMember(
    ownerId: string,
    chatId: string,
    recipient: Recipient,
  ) {
    await ensureWriteIndexes();
    const managed = {
      _id: chatId,
      type: "group" as const,
      createdBy: ownerId,
      members: ownerId,
    };
    if (!(await chats.exists(managed))) throw new ChatStoreError("not_found");
    const participantId = await recipientId(ownerId, recipient);
    await requireUsers([participantId]);
    const member = new mongoose.Types.ObjectId(participantId);
    const chat = await chats
      .findOneAndUpdate(
        {
          ...managed,
          $expr: {
            $or: [
              { $in: [member, "$members"] },
              { $lt: [{ $size: "$members" }, maxChatMembers] },
            ],
          },
        },
        { $addToSet: { members: member } },
        { returnDocument: "after" },
      )
      .lean()
      .exec();
    if (!chat) throw new ChatStoreError("group_full");
    return chatSummary(
      chat,
      await users.memberNames(chat.members.map((id) => id.toHexString())),
      ownerId,
    );
  }

  async function removeMember(
    ownerId: string,
    chatId: string,
    participantId: string,
  ) {
    if (ownerId === participantId) throw new ChatStoreError("invalid_chat");
    await ensureWriteIndexes();
    const chat = await chats
      .findOneAndUpdate(
        { _id: chatId, type: "group", createdBy: ownerId, members: ownerId },
        { $pull: { members: participantId } },
        { returnDocument: "before" },
      )
      .lean()
      .exec();
    if (!chat) throw new ChatStoreError("not_found");
    const remaining = chat.members.filter((id) => !id.equals(participantId));
    const removed = remaining.length !== chat.members.length;
    chat.members = remaining;
    return {
      removed,
      chat: chatSummary(
        chat,
        await users.memberNames(chat.members.map((id) => id.toHexString())),
        ownerId,
      ),
    };
  }

  async function list(userId: string) {
    const result = await chats
      .find({ members: userId })
      .sort({ lastMessageAt: -1, _id: -1 })
      .lean()
      .exec();
    const memberIds = new Set(
      result.flatMap((chat) => chat.members.map((id) => id.toHexString())),
    );
    const [names, readSequences] = await Promise.all([
      users.memberNames([...memberIds]),
      receipts.readSequences(
        userId,
        result.map((chat) => chat._id),
      ),
    ]);
    return Promise.all(
      result.map(async (chat) => {
        const unreadCount = await messages.countDocuments({
          chatId: chat._id,
          sequence: { $gt: readSequences.get(chat._id.toHexString()) ?? 0 },
          senderId: { $ne: userId },
          deletedAt: null,
        });
        return { ...chatSummary(chat, names, userId), unreadCount };
      }),
    );
  }

  async function isMember(userId: string, chatId: string) {
    return Boolean(await chats.exists({ _id: chatId, members: userId }));
  }

  async function memberIds(
    userId: string,
    chatId: string,
    requireAvailable = false,
  ) {
    const chat = await chats
      .findOne({
        _id: chatId,
        members: userId,
        ...(requireAvailable && { "blockedBy.0": { $exists: false } }),
      })
      .select("members")
      .lean()
      .exec();
    return chat?.members.map((member) => member.toHexString()) ?? [];
  }

  async function activity(userId: string, chatId: string) {
    const chat = await chats
      .findOne({ _id: chatId, members: userId })
      .select("members blockedBy mutationCount")
      .lean()
      .exec();
    if (!chat) throw new ChatStoreError("not_found");
    if (chat.blockedBy?.length) throw new ChatStoreError("chat_unavailable");
    return {
      members: chat.members.map((id) => id.toHexString()),
      mutationCount: chat.mutationCount ?? 0,
    };
  }

  async function memberships(userId: string) {
    const result = await chats
      .find({ members: userId, "blockedBy.0": { $exists: false } })
      .select("members")
      .lean()
      .exec();
    return result.map((chat) => ({
      chatId: chat._id.toHexString(),
      memberIds: chat.members.map((member) => member.toHexString()),
    }));
  }

  return {
    createDirect,
    createGroup,
    addMember,
    removeMember,
    list,
    isMember,
    memberIds,
    activity,
    memberships,
  };
}
