import {
  Schema,
  type Connection,
  type InferSchemaType,
  type Types,
} from "mongoose";
import { createReceiptStore } from "./receipts.js";

const storage = {
  autoCreate: false,
  autoIndex: false,
  bufferCommands: false,
  versionKey: false,
} as const;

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
    mutationCount: { type: Number },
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
    revision: { type: Number },
    editedAt: { type: Date },
    deletedAt: { type: Date },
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

export type StoredChat = InferSchemaType<typeof chatSchema> & {
  _id: Types.ObjectId;
};
export type StoredMessage = InferSchemaType<typeof messageSchema> & {
  _id: Types.ObjectId;
};

export const durableTransaction = {
  readPreference: "primary",
  writeConcern: { w: "majority" },
} as const;

export function createChatModels(connection: Connection) {
  const chats = connection.model("Chat", chatSchema, "chats");
  const messages = connection.model("Message", messageSchema, "messages");
  const reports = connection.model("Report", reportSchema, "reports");
  const receipts = createReceiptStore(connection);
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

  return { connection, chats, messages, reports, receipts, ensureWriteIndexes };
}

export type ChatModels = ReturnType<typeof createChatModels>;
