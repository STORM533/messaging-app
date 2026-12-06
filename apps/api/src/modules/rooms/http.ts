import type { Express, RequestHandler } from "express";
import { z } from "zod";
import {
  replyToLimit,
  type RateLimits,
} from "../../infrastructure/rate-limits.js";
import type { AppTokens } from "../auth/tokens.js";
import { RoomError, roomCode, type RoomStore } from "./store.js";

const body = z.strictObject({});
const statusFor = {
  collision: 503,
  closed: 404,
  locked: 423,
  full: 409,
  unauthorized: 401,
  forbidden: 403,
  invalid_guest: 400,
  message_id_conflict: 409,
} as const;

export function registerRoomRoutes(
  app: Express,
  rooms: RoomStore,
  tokens: AppTokens,
  trustedOrigin: string,
  limits?: RateLimits,
) {
  function route(create: boolean): RequestHandler {
    return async (request, response) => {
      response.set("Cache-Control", "no-store");
      const origin = request.get("Origin");
      if (origin && origin !== trustedOrigin) {
        response.status(403).json({ status: "untrusted_origin" });
        return;
      }
      const code = roomCode.safeParse(request.params.code);
      if (
        !body.safeParse(request.body ?? {}).success ||
        (!create && !code.success)
      ) {
        response.status(400).json({ status: "invalid_request" });
        return;
      }

      const authorization = request.get("Authorization");
      const token = authorization?.match(/^Bearer (\S+)$/i)?.[1];
      const guest = token ? await tokens.readGuest(token) : undefined;
      const user = token && !guest ? await tokens.readAccess(token) : undefined;
      if (authorization && !guest && !user) {
        response.status(401).json({ status: "unauthorized" });
        return;
      }
      if (user) response.locals.userId = user.userId;
      if (!create && guest && guest.roomCode !== code.data) {
        response.status(401).json({ status: "unauthorized" });
        return;
      }
      const identityLimit = guest
        ? await limits?.check(["guest", guest.guestId])
        : user && (await limits?.check(["user", user.userId]));
      const rejection =
        identityLimit ??
        (!create &&
          !guest &&
          code.success &&
          (await limits?.check(["room-code", code.data])));
      if (rejection) {
        replyToLimit(response, rejection);
        return;
      }

      try {
        if (create) {
          if (guest) await rooms.verify(guest);
          response.status(201).json(await rooms.create());
        } else if (code.success) {
          response.json(await rooms.join(code.data, guest));
        }
      } catch (error) {
        if (error instanceof RoomError) {
          response.status(statusFor[error.code]).json({ status: error.code });
        } else {
          response.status(503).json({ status: "unavailable" });
        }
      }
    };
  }

  app.post("/rooms", route(true));
  app.post("/rooms/:code/join", route(false));
}
