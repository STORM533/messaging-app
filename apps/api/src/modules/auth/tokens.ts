import { randomUUID } from "node:crypto";
import { SignJWT, jwtVerify, errors, type JWTPayload } from "jose";
import { z } from "zod";

const accessLifetime = 15 * 60;
export const refreshLifetime = 30 * 24 * 60 * 60;
export const guestLifetime = 24 * 60 * 60;
const algorithm = "HS256";
const userAudience = "messaging:user";
const refreshAudience = "messaging:refresh";
const guestAudience = "messaging:guest";
const userSubject = z.string().regex(/^[\da-f]{24}$/);
const userClaims = z.object({ sub: userSubject, family: z.uuidv4() });
const accessClaims = userClaims.extend({ exp: z.int().positive() });
const refreshClaims = userClaims.extend({ version: z.int().min(0) });
const guestClaims = z.object({
  sub: z.uuidv4(),
  room: z.string().regex(/^[A-Z2-7]{8}$/),
});

interface UserIdentity {
  userId: string;
  familyId: string;
}

export interface RefreshIdentity extends UserIdentity {
  version: number;
}

export interface GuestIdentity {
  guestId: string;
  roomCode: string;
}

export function createAppTokens(issuer: string, signingKey: Uint8Array) {
  function sign(
    audience: string,
    subject: string,
    payload: JWTPayload,
    iat: number,
    expiresAt: number,
  ) {
    return new SignJWT(payload)
      .setProtectedHeader({ alg: algorithm, typ: "JWT" })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(subject)
      .setIssuedAt(iat)
      .setExpirationTime(expiresAt)
      .sign(signingKey);
  }

  async function verify(
    value: string,
    audience: string,
    maxTokenAge: number,
  ): Promise<JWTPayload | undefined> {
    if (value.length > 4096) return undefined;
    try {
      const { payload } = await jwtVerify(value, signingKey, {
        algorithms: [algorithm],
        issuer,
        audience,
        typ: "JWT",
        requiredClaims: ["sub", "iat", "exp"],
        maxTokenAge,
      });
      return payload;
    } catch (error) {
      if (error instanceof errors.JOSEError) return undefined;
      throw error;
    }
  }

  return {
    issueAccess({ userId, familyId }: UserIdentity) {
      const now = Math.floor(Date.now() / 1000);
      return sign(
        userAudience,
        userId,
        { family: familyId, jti: randomUUID() },
        now,
        now + accessLifetime,
      );
    },

    async readAccess(value: string) {
      const result = accessClaims.safeParse(
        await verify(value, userAudience, accessLifetime),
      );
      if (result.success) {
        return {
          userId: result.data.sub,
          familyId: result.data.family,
          expiresAt: result.data.exp * 1000,
        };
      }
    },

    issueRefresh(
      { userId, familyId, version }: RefreshIdentity,
      expiresAt: Date,
    ) {
      const now = Math.floor(Date.now() / 1000);
      return sign(
        refreshAudience,
        userId,
        { family: familyId, version, jti: randomUUID() },
        now,
        Math.min(Math.floor(expiresAt.getTime() / 1000), now + refreshLifetime),
      );
    },

    async readRefresh(value: string) {
      const result = refreshClaims.safeParse(
        await verify(value, refreshAudience, refreshLifetime),
      );
      if (result.success) {
        return {
          userId: result.data.sub,
          familyId: result.data.family,
          version: result.data.version,
        };
      }
    },

    issueGuest({ guestId, roomCode }: GuestIdentity, expiresAt: Date) {
      const now = Math.floor(Date.now() / 1000);
      return sign(
        guestAudience,
        guestId,
        { room: roomCode },
        now,
        Math.min(Math.floor(expiresAt.getTime() / 1000), now + guestLifetime),
      );
    },

    async readGuest(value: string) {
      const result = guestClaims.safeParse(
        await verify(value, guestAudience, guestLifetime),
      );
      if (result.success) {
        return { guestId: result.data.sub, roomCode: result.data.room };
      }
    },
  };
}

export type AppTokens = ReturnType<typeof createAppTokens>;

export function readUserBearer(
  tokens: AppTokens,
  authorization: string | undefined,
) {
  const value = authorization?.match(/^Bearer (\S+)$/i)?.[1];
  return value ? tokens.readAccess(value) : Promise.resolve(undefined);
}
