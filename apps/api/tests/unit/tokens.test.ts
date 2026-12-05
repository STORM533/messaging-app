import { randomUUID } from "node:crypto";
import { decodeJwt } from "jose";
import { expect, it } from "vitest";
import { createAppTokens } from "../../src/modules/auth/tokens.js";

it("keeps access, refresh, and guest tokens in separate audiences", async () => {
  const tokens = createAppTokens("http://localhost:8080", new Uint8Array(32));
  const user = { userId: "123456789012345678901234", familyId: randomUUID() };
  const guest = { guestId: randomUUID(), roomCode: "ABCDEFG2" };
  const later = new Date(Date.now() + 48 * 60 * 60 * 1000);
  const access = await tokens.issueAccess(user);
  const refresh = await tokens.issueRefresh({ ...user, version: 0 }, later);
  const room = await tokens.issueGuest(guest, later);

  await expect(tokens.readAccess(access)).resolves.toMatchObject(user);
  await expect(tokens.readRefresh(refresh)).resolves.toEqual({
    ...user,
    version: 0,
  });
  await expect(tokens.readGuest(room)).resolves.toEqual(guest);
  await expect(tokens.readAccess(refresh)).resolves.toBeUndefined();
  await expect(tokens.readAccess(room)).resolves.toBeUndefined();
  await expect(tokens.readRefresh(access)).resolves.toBeUndefined();
  await expect(tokens.readGuest(access)).resolves.toBeUndefined();

  const accessClaims = decodeJwt(access);
  const guestClaims = decodeJwt(room);
  expect((accessClaims.exp ?? 0) - (accessClaims.iat ?? 0)).toBe(900);
  expect((guestClaims.exp ?? 0) - (guestClaims.iat ?? 0)).toBe(24 * 60 * 60);

  const untrustedTokens = createAppTokens(
    "http://localhost:8080",
    new Uint8Array(32).fill(1),
  );
  await expect(untrustedTokens.readAccess(access)).resolves.toBeUndefined();
  const expired = await tokens.issueGuest(guest, new Date(0));
  await expect(tokens.readGuest(expired)).resolves.toBeUndefined();
});
