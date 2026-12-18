import type { Connection } from "mongoose";
import { BackupControl } from "../../infrastructure/backup-control.js";
import { createChatMessages } from "./chat-messages.js";
import { createChatModels } from "./chat-models.js";
import { createMembership } from "./membership.js";
import { createModeration } from "./moderation.js";

export { ChatStoreError } from "./chat-store-error.js";
export { reportReasons } from "./chat-models.js";
export { maxChatMembers } from "./membership.js";

export function createChatStore(
  connection: Connection,
  backup = new BackupControl(),
) {
  const models = createChatModels(connection);
  const membership = createMembership(models);
  const messages = createChatMessages(models);
  const moderation = createModeration(models);

  return {
    createDirect: backup.guard(membership.createDirect),
    createGroup: backup.guard(membership.createGroup),
    addMember: backup.guard(membership.addMember),
    removeMember: backup.guard(membership.removeMember),
    setBlocked: backup.guard(moderation.setBlocked),
    report: backup.guard(moderation.report),
    list: membership.list,
    isMember: membership.isMember,
    memberIds: membership.memberIds,
    activity: membership.activity,
    memberships: membership.memberships,
    history: messages.history,
    recordReceipt: backup.guard(messages.recordReceipt),
    send: backup.guard(messages.send),
    revise: backup.guard(messages.revise),
  };
}

export type ChatStore = ReturnType<typeof createChatStore>;
