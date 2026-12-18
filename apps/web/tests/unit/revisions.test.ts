import { expect, it } from "vitest";
import { mergeMessages } from "../../src/messaging/messages";

it("keeps the newest revision when live, history and retry responses race", () => {
  const original = {
    id: "one",
    clientMsgId: "first",
    sequence: 1,
    createdAt: "2026-01-01T00:00:00Z",
    body: "before",
  };
  const second = { ...original, id: "two", clientMsgId: "next", sequence: 2 };
  const edit = { ...original, revision: 1, body: "edited" };
  const deleted = { ...original, revision: 2, body: "Message deleted" };
  expect(mergeMessages([second, edit], [deleted, original, edit])).toEqual([
    deleted,
    second,
  ]);
});
