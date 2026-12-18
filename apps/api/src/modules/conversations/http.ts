import type { Express, RequestHandler } from "express";
import { z } from "zod";
import {
  replyToLimit,
  type RateLimits,
} from "../../infrastructure/rate-limits.js";
import { readUserBearer, type AppTokens } from "../auth/tokens.js";
import { displayNameInput } from "../auth/users.js";
import { objectId } from "../messages/message-input.js";
import {
  ChatStoreError,
  maxChatMembers,
  reportReasons,
  type ChatStore,
} from "./chat-store.js";

const group = z.strictObject({
  type: z.literal("group"),
  name: z.string().trim().min(1).max(120),
});
const createInput = z.union([
  z.strictObject({ type: z.literal("direct"), participantId: objectId }),
  z.strictObject({
    type: z.literal("direct"),
    participantName: displayNameInput,
  }),
  group.extend({
    participantIds: z
      .array(objectId)
      .min(1)
      .max(maxChatMembers - 1),
  }),
  group.extend({
    participantNames: z
      .array(displayNameInput)
      .min(1)
      .max(maxChatMembers - 1),
  }),
]);
const memberInput = z.union([
  z.strictObject({ userId: objectId }),
  z.strictObject({ displayName: displayNameInput }),
]);

const reportInput = z.strictObject({
  reason: z.enum(reportReasons),
  messageId: objectId.optional(),
});

const statusForError = {
  chat_unavailable: 403,
  not_found: 404,
  invalid_chat: 400,
  invalid_cursor: 400,
  message_id_conflict: 409,
  group_full: 409,
  edit_expired: 403,
  revision_conflict: 409,
  recipient_not_found: 404,
  ambiguous_name: 409,
} as const;

const historyQuery = z.strictObject({
  before: objectId.optional(),
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(100))
    .default(50),
});

export type ChatAvailabilityListener = (
  chatId: string,
  memberIds: string[],
) => void;

export function registerChatRoutes(
  app: Express,
  chats: ChatStore,
  tokens: AppTokens,
  limits?: RateLimits,
  onChatAvailability?: ChatAvailabilityListener,
) {
  function withUser(
    handler: (
      userId: string,
      request: Parameters<RequestHandler>[0],
      response: Parameters<RequestHandler>[1],
    ) => Promise<void>,
  ): RequestHandler {
    return async (request, response) => {
      response.set("Cache-Control", "no-store");
      const principal = await readUserBearer(
        tokens,
        request.get("Authorization"),
      );
      if (!principal) {
        response.status(401).json({ status: "unauthorized" });
        return;
      }
      response.locals.userId = principal.userId;
      const rejection = await limits?.check(["user", principal.userId]);
      if (rejection) {
        replyToLimit(response, rejection);
        return;
      }
      try {
        await handler(principal.userId, request, response);
      } catch (error) {
        if (!(error instanceof ChatStoreError)) throw error;
        response
          .status(statusForError[error.code])
          .json({ status: error.code });
      }
    };
  }

  function notifyMembers(chatId: string, members: string[]) {
    try {
      onChatAvailability?.(chatId, members);
    } catch {
      // The write is durable. Reconnect also refreshes membership.
    }
  }

  app.post(
    "/chats",
    withUser(async (userId, request, response) => {
      const input = createInput.safeParse(request.body);
      if (!input.success) {
        response.status(400).json({ status: "invalid_request" });
        return;
      }
      const data = input.data;
      const chat =
        data.type === "direct"
          ? await chats.createDirect(
              userId,
              "participantId" in data
                ? data.participantId
                : { displayName: data.participantName },
            )
          : await chats.createGroup(
              userId,
              data.name,
              "participantIds" in data
                ? data.participantIds
                : data.participantNames.map((displayName) => ({ displayName })),
            );
      if (chat.type === "group") notifyMembers(chat.id, chat.members);
      response.json(chat);
    }),
  );

  app.get(
    "/chats",
    withUser(async (userId, _request, response) => {
      response.json({ chats: await chats.list(userId) });
    }),
  );

  function changeBlock(blocked: boolean) {
    return withUser(async (userId, request, response) => {
      const chatId = objectId.safeParse(request.params.id);
      if (!chatId.success) {
        response.status(400).json({ status: "invalid_request" });
        return;
      }
      const { state, changed, memberIds } = await chats.setBlocked(
        userId,
        chatId.data,
        blocked,
      );
      if (changed) {
        try {
          onChatAvailability?.(chatId.data, memberIds);
        } catch {
          // The change is durable; clients also fetch current state on reconnect.
        }
      }
      response.json(state);
    });
  }
  app.post("/chats/:id/block", changeBlock(true));
  app.delete("/chats/:id/block", changeBlock(false));

  app.post(
    "/chats/:id/reports",
    withUser(async (userId, request, response) => {
      const chatId = objectId.safeParse(request.params.id);
      const input = reportInput.safeParse(request.body);
      if (!chatId.success || !input.success) {
        response.status(400).json({ status: "invalid_request" });
        return;
      }
      const { reason, messageId } = input.data;
      response
        .status(201)
        .json(await chats.report(userId, chatId.data, reason, messageId));
    }),
  );

  app.post(
    "/chats/:id/members",
    withUser(async (userId, request, response) => {
      const chatId = objectId.safeParse(request.params.id);
      const member = memberInput.safeParse(request.body);
      if (!chatId.success || !member.success) {
        response.status(400).json({ status: "invalid_request" });
        return;
      }
      const updated = await chats.addMember(
        userId,
        chatId.data,
        "userId" in member.data ? member.data.userId : member.data,
      );
      notifyMembers(updated.id, updated.members);
      response.json(updated);
    }),
  );

  app.delete(
    "/chats/:id/members/:userId",
    withUser(async (userId, request, response) => {
      const chatId = objectId.safeParse(request.params.id);
      const member = objectId.safeParse(request.params.userId);
      if (!chatId.success || !member.success) {
        response.status(400).json({ status: "invalid_request" });
        return;
      }
      const { chat, removed } = await chats.removeMember(
        userId,
        chatId.data,
        member.data,
      );
      if (removed) notifyMembers(chat.id, [...chat.members, member.data]);
      response.json(chat);
    }),
  );

  app.get(
    "/chats/:id/messages",
    withUser(async (userId, request, response) => {
      const chatId = objectId.safeParse(request.params.id);
      const query = historyQuery.safeParse(request.query);
      if (!chatId.success || !query.success) {
        response.status(400).json({ status: "invalid_request" });
        return;
      }
      const { before, limit } = query.data;
      const history = await chats.history(userId, chatId.data, {
        limit,
        ...(before && { before }),
      });
      response.json(history);
    }),
  );
}
