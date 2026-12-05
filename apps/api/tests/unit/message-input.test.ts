import { expect, it } from "vitest";
import { sendMessageInput } from "../../src/modules/messages/message-input.js";

it("enforces the 2,000 UTF-8 byte limit without splitting Unicode", () => {
  const input = { chatId: "123456789012345678901234", clientMsgId: "fixture" };
  for (const body of ["x".repeat(2000), "😀".repeat(500)]) {
    expect(sendMessageInput.safeParse({ ...input, body }).success).toBe(true);
  }
  for (const body of [
    "x".repeat(2001),
    "😀".repeat(500) + "x",
    String.fromCharCode(0xd800),
  ]) {
    expect(sendMessageInput.safeParse({ ...input, body }).success).toBe(false);
  }
});
