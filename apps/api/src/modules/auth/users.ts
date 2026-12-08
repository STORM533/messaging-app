import mongoose, {
  Schema,
  type Connection,
  type InferSchemaType,
  type Types,
} from "mongoose";
import type { IDToken } from "openid-client";
import { z } from "zod";

export const displayNameInput = z
  .string()
  .refine((name) => !/\p{Cc}/u.test(name))
  .trim()
  .min(1)
  .max(200);

const nameCollation = { locale: "en", strength: 2 };

const googleClaims = z.object({
  iss: z.literal("https://accounts.google.com"),
  sub: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[!-~]+$/),
  email: z.email().max(254),
  name: displayNameInput.optional().catch(undefined),
  picture: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .optional()
    .catch(undefined),
});

const userSchema = new Schema(
  {
    issuer: { type: String, required: true, immutable: true },
    subject: { type: String, required: true, immutable: true },
    email: { type: String, required: true },
    displayName: { type: String, default: null },
    customDisplayName: { type: String },
    avatar: { type: String, default: null },
    createdAt: { type: Date, required: true, immutable: true },
    lastSeenAt: { type: Date, required: true },
  },
  {
    autoCreate: false,
    autoIndex: false,
    bufferCommands: false,
    versionKey: false,
  },
);

userSchema.index({ issuer: 1, subject: 1 }, { unique: true });
userSchema.index({ email: 1 });
userSchema.index(
  { customDisplayName: 1, displayName: 1 },
  { collation: nameCollation },
);

export class InvalidGoogleIdentity extends Error {
  constructor() {
    super("Invalid Google identity");
  }
}

export function createGoogleUsers(connection: Connection) {
  const users = connection.model("User", userSchema, "users");
  let indexes: ReturnType<typeof users.createIndexes> | undefined;

  function ensureIndexes() {
    return (indexes ??= users.createIndexes().catch((error: unknown) => {
      indexes = undefined;
      throw error;
    }));
  }

  async function upsert(verifiedClaims: IDToken) {
    const claims = googleClaims.safeParse(verifiedClaims);
    if (!claims.success) throw new InvalidGoogleIdentity();

    // Wait for the uniqueness constraint before accepting any identity writes.
    await ensureIndexes();
    const { iss, sub, email, name, picture } = claims.data;
    const identity = { issuer: iss, subject: sub };
    const now = new Date();
    const update = {
      $set: { email, displayName: name ?? null, avatar: picture ?? null },
      $setOnInsert: { createdAt: now },
      $max: { lastSeenAt: now },
    };
    const options = { returnDocument: "after" } as const;

    const user = await users
      .findOneAndUpdate(identity, update, { ...options, upsert: true })
      .lean()
      .exec()
      .catch((error: unknown) => {
        if (
          error instanceof mongoose.mongo.MongoServerError &&
          error.code === 11000
        ) {
          // A concurrent upsert won the unique identity slot.
          return users
            .findOneAndUpdate(identity, update, options)
            .lean()
            .exec();
        }
        throw error;
      });
    if (!user) throw new Error("Google identity could not be saved");

    return profile(user);
  }

  async function findById(userId: string) {
    const user = await users.findById(userId).lean().exec();
    return user ? profile(user) : null;
  }

  async function updateDisplayName(userId: string, displayName: string) {
    const user = await users
      .findByIdAndUpdate(
        userId,
        { $set: { customDisplayName: displayName } },
        { returnDocument: "after" },
      )
      .lean()
      .exec();
    return user ? profile(user) : null;
  }

  async function findRecipients(callerId: string, name: string) {
    await ensureIndexes();
    const matches = await users
      .find({
        _id: { $ne: callerId },
        $or: [
          { customDisplayName: name },
          { customDisplayName: null, displayName: name },
        ],
      })
      .collation(nameCollation)
      .select("_id")
      .limit(2)
      .lean()
      .exec();
    return matches.map((user) => user._id.toHexString());
  }

  async function memberNames(memberIds: string[]) {
    const members = await users
      .find({ _id: { $in: memberIds } })
      .select("displayName customDisplayName")
      .lean()
      .exec();
    return new Map(
      members.map((user) => [user._id.toHexString(), activeName(user)]),
    );
  }

  return { upsert, findById, updateDisplayName, findRecipients, memberNames };
}

function activeName(
  user: Pick<
    InferSchemaType<typeof userSchema>,
    "customDisplayName" | "displayName"
  >,
) {
  return user.customDisplayName ?? user.displayName ?? null;
}

function profile(
  user: InferSchemaType<typeof userSchema> & { _id: Types.ObjectId },
) {
  return {
    id: user._id.toHexString(),
    email: user.email,
    displayName: activeName(user),
    avatar: user.avatar,
    createdAt: user.createdAt,
    lastSeenAt: user.lastSeenAt,
  };
}
