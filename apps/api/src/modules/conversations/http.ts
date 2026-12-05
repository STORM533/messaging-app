import type { Express, RequestHandler } from "express";
import { z } from "zod";
import { readUserBearer, type AppTokens } from "../auth/tokens.js";
import { objectId } from "../messages/message-input.js";
import { ChatStoreError, type ChatStore } from "./chat-store.js";

const createInput = z.strictObject({
  type: z.literal("direct"),
  participantId: objectId,
});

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
      try {
        await handler(principal.userId, request, response);
      } catch (error) {
        if (!(error instanceof ChatStoreError)) throw error;
        response
          .status(error.code === "not_found" ? 404 : 400)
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
      response.json(await chats.createDirect(userId, input.data.participantId));
    }),
  );

  app.get(
    "/chats",
    withUser(async (userId, _request, response) => {
      response.json({ chats: await chats.list(userId) });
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
