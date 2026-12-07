// Seed independent synthetic users in the disposable MongoDB using application code.
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import { createAppTokens } from "./apps/api/dist/modules/auth/tokens.js";
import { createGoogleUsers } from "./apps/api/dist/modules/auth/users.js";

const connection = await mongoose
  .createConnection(process.env.MONGODB_URI)
  .asPromise();
try {
  const users = createGoogleUsers(connection);
  const tokens = createAppTokens(
    "http://localhost",
    Buffer.from(process.env.APP_JWT_KEY, "base64url"),
  );
  const credentials = [];
  for (let start = 0; start < 5000; start += 20) {
    const group = await Promise.all(
      Array.from({ length: 20 }, async (_, offset) => {
        const sub = `capacity-${start + offset}`;
        const user = await users.upsert({
          iss: "https://accounts.google.com",
          sub,
          email: `${sub}@example.invalid`,
        });
        return tokens.issueAccess({ userId: user.id, familyId: randomUUID() });
      }),
    );
    credentials.push(...group);
  }
  process.stdout.write(JSON.stringify(credentials));
} finally {
  await connection.close();
}
