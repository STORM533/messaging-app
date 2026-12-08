import mongoose, {
  Schema,
  type Connection,
  type InferSchemaType,
  type Types,
} from "mongoose";
import { BackupControl } from "../../infrastructure/backup-control.js";
import { createGoogleUsers } from "../auth/users.js";
import type { SendMessageInput } from "../messages/message-input.js";
import { createReceiptStore, type ReceiptState } from "../messages/receipts.js";

const storage = {
  autoCreate: false,
  autoIndex: false,
  bufferCommands: false,
  versionKey: false,
} as const;

export const maxChatMembers = 50;
export const reportReasons = [
  "spam",
  "harassment",
  "threats",
  "other",
] as const;

const chatSchema = new Schema(
  {
    type: { type: String, enum: ["direct", "group"], required: true },
    directKey: { type: String, immutable: true },
    blockedBy: { type: [Schema.Types.ObjectId], default: undefined },
    name: { type: String, default: null },
    members: { type: [Schema.Types.ObjectId], required: true },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    createdAt: { type: Date, required: true, immutable: true },
    lastMessageAt: { type: Date, default: null },
    lastSequence: { type: Number, required: true },
  },
  storage,
);
chatSchema.index(
  { directKey: 1 },
  { unique: true, partialFilterExpression: { type: "direct" } },
);
chatSchema.index({ members: 1, lastMessageAt: -1, _id: -1 });

const messageSchema = new Schema(
  {
    chatId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    senderId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    sequence: { type: Number, required: true, immutable: true },
    body: { type: String, required: true },
    clientMsgId: { type: String, required: true, immutable: true },
    createdAt: { type: Date, required: true, immutable: true },
  },
  storage,
);
messageSchema.index({ chatId: 1, sequence: -1 }, { unique: true });
messageSchema.index({ chatId: 1, clientMsgId: 1 }, { unique: true });

const reportSchema = new Schema(
  {
    chatId: { type: Schema.Types.ObjectId, required: true },
    reporterId: { type: Schema.Types.ObjectId, required: true },
    reason: { type: String, enum: reportReasons, required: true },
    messageId: { type: Schema.Types.ObjectId },
    createdAt: { type: Date, required: true },
  },
  storage,
);

type Recipient = string | { displayName: string };

type StoredChat = InferSchemaType<typeof chatSchema> & { _id: Types.ObjectId };
type StoredMessage = InferSchemaType<typeof messageSchema> & {
  _id: Types.ObjectId;
};

interface HistoryOptions {
  before?: string;
  after?: string;
  limit: number;
}

export class ChatStoreError extends Error {
  constructor(
    readonly code:
      | "not_found"
      | "chat_unavailable"
      | "invalid_chat"
      | "invalid_cursor"
      | "message_id_conflict"
      | "group_full"
      | "recipient_not_found"
      | "ambiguous_name",
  ) {
    super(code);
  }
}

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

const durableTransaction = {
  readPreference: "primary",
  writeConcern: { w: "majority" },
} as const;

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

export function createChatStore(
  connection: Connection,
  backup = new BackupControl(),
) {
  const chats = connection.model("Chat", chatSchema, "chats");
  const messages = connection.model("Message", messageSchema, "messages");
  const reports = connection.model("Report", reportSchema, "reports");
  const receipts = createReceiptStore(connection);
  const users = createGoogleUsers(connection);
  let indexes: Promise<void> | undefined;

  async function createIndexes() {
    await chats.createIndexes();
    await messages.createIndexes();
    await receipts.ensureIndexes();
  }

  function ensureWriteIndexes() {
    return (indexes ??= createIndexes().catch((error: unknown) => {
      indexes = undefined;
      throw error;
    }));
  }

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
        { returnDocument: "after" },
      )
      .lean()
      .exec();
    if (!chat) throw new ChatStoreError("not_found");
    return chatSummary(
      chat,
      await users.memberNames(chat.members.map((id) => id.toHexString())),
      ownerId,
    );
  }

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

  async function memberships(userId: string) {
    const result = await chats
      .find({ members: userId })
      .select("members")
      .lean()
      .exec();
    return result.map((chat) => ({
      chatId: chat._id.toHexString(),
      memberIds: chat.members.map((member) => member.toHexString()),
    }));
  }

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

  return {
    createDirect: backup.guard(createDirect),
    createGroup: backup.guard(createGroup),
    addMember: backup.guard(addMember),
    removeMember: backup.guard(removeMember),
    setBlocked: backup.guard(setBlocked),
    report: backup.guard(report),
    list,
    isMember,
    memberIds,
    memberships,
    history,
    recordReceipt: backup.guard(recordReceipt),
    send: backup.guard(send),
  };
}

export type ChatStore = ReturnType<typeof createChatStore>;
