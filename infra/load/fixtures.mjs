// Run on stdin in an API container in the disposable Compose project.
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { createGoogleUsers } from "./apps/api/dist/modules/auth/users.js";
import { createAppTokens } from "./apps/api/dist/modules/auth/tokens.js";
import { createChatStore } from "./apps/api/dist/modules/conversations/chat-store.js";

const count = Number(process.argv[2]);
if (![2, 16].includes(count)) throw new Error("Unexpected fixture size");
const connection = await mongoose
  .createConnection(process.env.MONGODB_URI)
  .asPromise();
try {
  const users = createGoogleUsers(connection);
  const chats = createChatStore(connection);
  const tokens = createAppTokens(
    "http://localhost",
    Buffer.from(process.env.APP_JWT_KEY, "base64url"),
  );
  const pairs = [];
  for (let i = 0; i < count; i++) {
    const members = [];
    for (const role of ["sender", "receiver"]) {
      const subject = `load-${i}-${role}`;
      const user = await users.upsert({
        iss: "https://accounts.google.com",
        sub: subject,
        email: `${subject}@example.invalid`,
      });
      const token = await tokens.issueAccess({
        userId: user.id,
        familyId: randomUUID(),
      });
      members.push({ id: user.id, token });
    }
    const [sender, receiver] = members;
    const chat = await chats.createDirect(sender.id, receiver.id);
    pairs.push({ sender, receiver, chatId: chat.id });
  }
  process.stdout.write(JSON.stringify(pairs));
} finally {
  await connection.close();
}
