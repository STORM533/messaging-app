import { decodeJwt } from "jose";
import type { Server } from "socket.io";
import { z } from "zod";
import type { Drain } from "../../infrastructure/drain.js";
import type { Metrics } from "../../infrastructure/metrics.js";
import {
  limitConnectError,
  type RateLimits,
} from "../../infrastructure/rate-limits.js";
import type { AppTokens } from "../auth/tokens.js";
import type {
  Failure,
  HandleRoomEvent,
  RoomNamespace,
} from "./socket-events.js";
import { createRoomLifecycle } from "./socket-lifecycle.js";
import { registerRoomMessages } from "./socket-messages.js";
import { RoomError, type RoomStore } from "./store.js";

const handshake = z.strictObject({ token: z.string().min(1).max(4096) });

export function attachRoomSocket(
  io: Server,
  rooms: RoomStore,
  tokens: AppTokens,
  drain?: Drain,
  limits?: RateLimits,
  metrics?: Pick<
    Metrics,
    "messageStored" | "startDelivery" | "socketAuthFailure"
  >,
) {
  // The room and persistent chat namespaces share one Engine.IO transport.
  const namespace = io.of("/room") as unknown as RoomNamespace;
  const lifecycle = createRoomLifecycle(namespace, rooms, drain);

  namespace.use(async (socket, next) => {
    const finish = drain?.enter();
    try {
      if (drain && !finish) throw new Error("unavailable");
      const host = limits?.ip(
        socket.handshake.address,
        socket.handshake.headers["x-real-ip"],
      );
      const ipLimit = host && (await limits?.check(host));
      if (ipLimit) {
        next(limitConnectError(ipLimit));
        return;
      }
      const input = handshake.safeParse(socket.handshake.auth);
      const guest = input.success
        ? await tokens.readGuest(input.data.token)
        : undefined;
      const expires =
        guest && input.success ? decodeJwt(input.data.token).exp : undefined;
      if (!guest || typeof expires !== "number") {
        metrics?.socketAuthFailure("socket_credential");
        next(new Error("unauthorized"));
        return;
      }
      const identityLimit = await limits?.check(["guest", guest.guestId]);
      if (identityLimit) {
        next(limitConnectError(identityLimit));
        return;
      }
      await lifecycle.serial(guest.roomCode, () =>
        rooms.attach(guest, socket.id),
      );
      socket.data = { guest, expiresAt: expires * 1000 };
      next();
    } catch (error) {
      if (error instanceof RoomError && error.code === "unauthorized") {
        metrics?.socketAuthFailure("room_access");
      }
      next(new Error(error instanceof RoomError ? error.code : "unavailable"));
    } finally {
      finish?.();
    }
  });

  namespace.on("connection", (socket) => {
    const { guest, expiresAt } = socket.data;
    const code = guest.roomCode;
    const device = socket.id;
    const host = limits?.ip(
      socket.handshake.address,
      socket.handshake.headers["x-real-ip"],
    );
    const handle: HandleRoomEvent = (schema, execute) => {
      return async (input, reply) => {
        const parsed = schema.safeParse(input);
        const finish = drain?.enter();
        try {
          if (drain && !finish) throw new Error("unavailable");
          const rejection =
            host &&
            (await limits?.check(
              host,
              ["guest", guest.guestId],
              ["socket", device],
            ));
          if (rejection) {
            const failure = {
              ok: false,
              ...rejection,
              message: "Room request could not be completed",
            } as const;
            if (typeof reply === "function") reply(failure);
            else socket.emit("error", failure);
            return;
          }
          if (
            Date.now() >= expiresAt ||
            (parsed.success && parsed.data.roomCode !== code)
          )
            throw new RoomError("unauthorized");
          if (!parsed.success) {
            const error = {
              ok: false,
              code: "invalid_request",
              message: "Invalid room request",
            } as const;
            if (typeof reply === "function") reply(error);
            else socket.emit("error", error);
            return;
          }
          await lifecycle.serial(code, async () => {
            if (!socket.connected || Date.now() >= expiresAt)
              throw new RoomError("unauthorized");
            const { data, afterAck } = await execute(parsed.data);
            if (typeof reply === "function") reply({ ok: true, ...data });
            afterAck?.();
          });
        } catch (error) {
          if (
            error instanceof RoomError &&
            (error.code === "unauthorized" || error.code === "forbidden")
          ) {
            metrics?.socketAuthFailure(
              Date.now() >= expiresAt ? "socket_expired" : "room_access",
            );
          }
          const failure: Failure = {
            ok: false,
            code: error instanceof RoomError ? error.code : "unavailable",
            message: "Room request could not be completed",
          };
          if (typeof reply === "function") reply(failure);
          else socket.emit("error", failure);
        } finally {
          finish?.();
        }
      };
    };

    lifecycle.connect(socket, handle);
    registerRoomMessages(socket, rooms, handle, metrics);
  });

  const timer = setInterval(() => void lifecycle.sweep(), 500);
  timer.unref();
  io.httpServer.once("close", () => clearInterval(timer));
}
