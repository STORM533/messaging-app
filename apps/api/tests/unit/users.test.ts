import mongoose from "mongoose";
import type { IDToken } from "openid-client";
import { expect, it } from "vitest";
import {
  createGoogleUsers,
  InvalidGoogleIdentity,
} from "../../src/modules/auth/users.js";

it("rejects invalid identity claims before trying to write to MongoDB", async () => {
  const claims: IDToken = {
    iss: "https://accounts.google.com",
    sub: "fixture-subject",
    aud: "fixture-client",
    iat: 1,
    exp: 2,
    email: "fixture@example.test",
  };
  const database = mongoose.createConnection();
  try {
    const users = createGoogleUsers(database);
    for (const identity of [
      { ...claims, iss: "https://untrusted.example.test" },
      { ...claims, sub: "" },
      { ...claims, email: { $ne: null } },
    ]) {
      await expect(users.upsert(identity)).rejects.toThrow(
        InvalidGoogleIdentity,
      );
    }
  } finally {
    await database.destroy();
  }
});
