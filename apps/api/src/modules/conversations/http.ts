import type { Express, RequestHandler } from "express";
import { z } from "zod";
import {
  replyToLimit,
  type RateLimits,
} from "../../infrastructure/rate-limits.js";
import { readUserBearer, type AppTokens } from "../auth/tokens.js";
import { objectId } from "../messages/message-input.js";
import {
  ChatStoreError,
  maxChatMembers,
  type ChatStore,
} from "./chat-store.js";

const createInput = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("direct"), participantId: objectId }),
  z.strictObject({
    type: z.literal("group"),
    name: z.string().trim().min(1).max(120),
    participantIds: z
      .array(objectId)
      .min(1)
      .max(maxChatMembers - 1),
  }),
]);

const memberInput = z.strictObject({ userId: objectId });

const statusForError = {
  not_found: 404,
  invalid_chat: 400,
  invalid_cursor: 400,
  message_id_conflict: 409,
  group_full: 409,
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

export function registerChatRoutes(
  app: Express,
  chats: ChatStore,
  tokens: AppTokens,
  limits?: RateLimits,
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

  app.post(
    "/chats",
    withUser(async (userId, request, response) => {
      const input = createInput.safeParse(request.body);
      if (!input.success) {
        response.status(400).json({ status: "invalid_request" });
        return;
      }
      const chat =
        input.data.type === "direct"
          ? await chats.createDirect(userId, input.data.participantId)
          : await chats.createGroup(
              userId,
              input.data.name,
              input.data.participantIds,
            );
      response.json(chat);
    }),
  );

  app.get(
    "/chats",
    withUser(async (userId, _request, response) => {
      response.json({ chats: await chats.list(userId) });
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
      response.json(
        await chats.addMember(userId, chatId.data, member.data.userId),
      );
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
      response.json(await chats.removeMember(userId, chatId.data, member.data));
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
