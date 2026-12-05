import { randomUUID } from "node:crypto";
import type { RedisClientType } from "redis";
import { guestLifetime, type AppTokens, type GuestIdentity } from "./tokens.js";

export function guestSessionKey({ roomCode, guestId }: GuestIdentity) {
  return `room:${roomCode}:guest:${guestId}`;
}

export function createGuestSessions(
  redis: Pick<RedisClientType, "set" | "exists" | "del">,
  tokens: AppTokens,
) {
  async function issue(roomCode: string, roomExpiresAt: Date) {
    const now = Date.now();
    const deadline = Math.min(
      roomExpiresAt.getTime(),
      now + guestLifetime * 1000,
    );
    if (
      !Number.isFinite(deadline) ||
      Math.floor(deadline / 1000) <= Math.floor(now / 1000)
    ) {
      throw new Error("Guest room has expired");
    }

    const identity = { guestId: randomUUID(), roomCode };
    const expiresAt = new Date(deadline);
    const token = await tokens.issueGuest(identity, expiresAt);
    const saved = await redis.set(guestSessionKey(identity), "1", {
      expiration: { type: "PXAT", value: deadline },
      condition: "NX",
    });
    if (saved !== "OK") throw new Error("Guest identity could not be saved");

    return { ...identity, token, expiresAt };
  }

  async function read(token: string, roomCode: string) {
    const identity = await tokens.readGuest(token);
    if (
      identity?.roomCode === roomCode &&
      (await redis.exists(guestSessionKey(identity))) === 1
    ) {
      return identity;
    }
  }

  async function revoke(identity: GuestIdentity) {
    await redis.del(guestSessionKey(identity));
  }

  return { issue, read, revoke };
}
