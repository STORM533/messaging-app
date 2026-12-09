import {
  Schema,
  type ClientSession,
  type Connection,
  type InferSchemaType,
  type Types,
} from "mongoose";

const receiptSchema = new Schema(
  {
    chatId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    userId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    lastDeliveredId: { type: Schema.Types.ObjectId, default: null },
    lastReadId: { type: Schema.Types.ObjectId, default: null },
    deliveredSequence: { type: Number, default: 0 },
    readSequence: { type: Number, default: 0 },
    updatedAt: { type: Date, required: true },
  },
  {
    autoCreate: false,
    autoIndex: false,
    bufferCommands: false,
    versionKey: false,
  },
);
receiptSchema.index({ chatId: 1, userId: 1 }, { unique: true });

export type ReceiptState = "delivered" | "read";

function receiptView(receipt: InferSchemaType<typeof receiptSchema>) {
  return {
    chatId: receipt.chatId.toHexString(),
    userId: receipt.userId.toHexString(),
    lastDeliveredId: receipt.lastDeliveredId?.toHexString() ?? null,
    lastReadId: receipt.lastReadId?.toHexString() ?? null,
    updatedAt: receipt.updatedAt,
  };
}

export function createReceiptStore(connection: Connection) {
  const receipts = connection.model("Receipt", receiptSchema, "receipts");

  async function readSequences(userId: string, chats: Types.ObjectId[]) {
    const result = await receipts
      .find({ userId, chatId: { $in: chats } })
      .select("chatId readSequence")
      .lean()
      .exec();
    return new Map(
      result.map((receipt) => [
        receipt.chatId.toHexString(),
        receipt.readSequence ?? 0,
      ]),
    );
  }

  async function snapshot(chatId: string, memberIds: Types.ObjectId[]) {
    const result = await receipts
      .find({ chatId, userId: { $in: memberIds } })
      .lean()
      .exec();
    return result.map(receiptView);
  }

  async function record(
    userId: string,
    chatId: string,
    message: { _id: Types.ObjectId; sequence: number },
    state: ReceiptState,
    session: ClientSession,
  ) {
    const stored = await receipts
      .findOne({ chatId, userId })
      .session(session)
      .exec();
    const receipt = stored ?? new receipts({ chatId, userId });
    const advancesDelivery =
      message.sequence > (receipt.deliveredSequence ?? 0);
    const advancesRead =
      state === "read" && message.sequence > (receipt.readSequence ?? 0);
    if (advancesDelivery) {
      receipt.deliveredSequence = message.sequence;
      receipt.lastDeliveredId = message._id;
    }
    if (advancesRead) {
      receipt.readSequence = message.sequence;
      receipt.lastReadId = message._id;
    }
    const changed = advancesDelivery || advancesRead;
    if (changed) {
      receipt.updatedAt = new Date();
      await receipt.save({ session });
    }
    return { ...receiptView(receipt), state, changed };
  }

  return {
    ensureIndexes: () => receipts.createIndexes(),
    readSequences,
    snapshot,
    record,
  };
}
