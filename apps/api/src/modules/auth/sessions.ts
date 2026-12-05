import { createHash, randomUUID } from "node:crypto";
import { Schema, type Connection } from "mongoose";
import {
  refreshLifetime,
  type AppTokens,
  type RefreshIdentity,
} from "./tokens.js";

const sessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    familyId: { type: String, required: true, immutable: true },
    version: { type: Number, required: true },
    refreshHash: { type: String, required: true },
    expiresAt: { type: Date, required: true, immutable: true },
    userAgent: { type: String },
    ip: { type: String },
    revokedAt: { type: Date, default: null },
  },
  {
    autoCreate: false,
    autoIndex: false,
    bufferCommands: false,
    versionKey: false,
  },
);

sessionSchema.index({ familyId: 1 }, { unique: true });
sessionSchema.index({ userId: 1 });
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

interface ClientMetadata {
  userAgent?: string;
  ip?: string;
}

function hash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function createSessions(connection: Connection, tokens: AppTokens) {
  const sessions = connection.model("Session", sessionSchema, "sessions");
  let indexes: ReturnType<typeof sessions.createIndexes> | undefined;

  async function begin(userId: string, client: ClientMetadata) {
    await (indexes ??= sessions.createIndexes().catch((error: unknown) => {
      indexes = undefined;
      throw error;
    }));

    const familyId = randomUUID();
    const expiresAt = new Date(
      (Math.floor(Date.now() / 1000) + refreshLifetime) * 1000,
    );
    const identity = { userId, familyId, version: 0 };
    const refreshToken = await tokens.issueRefresh(identity, expiresAt);
    const accessToken = await tokens.issueAccess(identity);
    await sessions.create({
      ...identity,
      expiresAt,
      refreshHash: hash(refreshToken),
      userAgent: client.userAgent?.slice(0, 512) ?? null,
      ip: client.ip?.slice(0, 64) ?? null,
    });

    return { accessToken, refreshToken, expiresAt };
  }

  async function refresh(value: string) {
    const identity = await tokens.readRefresh(value);
    if (!identity) return undefined;
    const { userId, familyId, version } = identity;
    const active = {
      userId,
      familyId,
      revokedAt: null,
      expiresAt: { $gt: new Date() },
    };
    const current = { ...active, version, refreshHash: hash(value) };
    const session = await sessions
      .findOne(current)
      .select("expiresAt")
      .lean()
      .exec();

    if (session) {
      const next: RefreshIdentity = { userId, familyId, version: version + 1 };
      const refreshToken = await tokens.issueRefresh(next, session.expiresAt);
      const accessToken = await tokens.issueAccess(next);
      const result = await sessions.updateOne(
        { ...current, expiresAt: { $gt: new Date() } },
        { $set: { version: next.version, refreshHash: hash(refreshToken) } },
      );
      if (result.modifiedCount === 1) {
        return { accessToken, refreshToken, expiresAt: session.expiresAt };
      }
    }

    // Only an authentic token for an earlier version proves a replay.
    // A concurrent refresh that lost the compare-and-set has that version too.
    await sessions.updateOne(
      { ...active, expiresAt: { $gt: new Date() }, version: { $gt: version } },
      { $set: { revokedAt: new Date() } },
    );
    return undefined;
  }

  async function logout(userId: string, familyId: string) {
    await sessions.updateOne(
      { userId, familyId, revokedAt: null },
      { $set: { revokedAt: new Date() } },
    );
  }

  return { begin, refresh, logout };
}
