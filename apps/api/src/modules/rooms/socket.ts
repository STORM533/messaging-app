import { decodeJwt } from "jose";
import type { Namespace, Server } from "socket.io";
import { z } from "zod";
import type { Drain } from "../../infrastructure/drain.js";
import type { Metrics } from "../../infrastructure/metrics.js";
import {
  limitConnectError,
  type RateLimits,
} from "../../infrastructure/rate-limits.js";
import type { AppTokens, GuestIdentity } from "../auth/tokens.js";
import { clientMessageId, messageBody } from "../messages/message-input.js";
import {
  RoomError,
  roomCode,
  type RoomState,
  type RoomStore,
} from "./store.js";

const handshake = z.strictObject({ token: z.string().min(1).max(4096) });
const roomInput = z.strictObject({ roomCode });
const sendInput = roomInput.extend({
  clientMsgId: clientMessageId,
  body: messageBody,
});
const lockInput = roomInput.extend({ locked: z.boolean() });
const removeInput = roomInput.extend({ guestId: z.uuidv4() });
const extendInput = roomInput.extend({ seconds: z.int().min(1).max(86400) });
type Failure = {
  ok: false;
  code: string;
  message: string;
  retryAfter?: number;
};
type Listener = (input: unknown, reply?: (value: object) => void) => void;
type RoomMessage = Awaited<ReturnType<RoomStore["send"]>>["message"];
type RoomView = Awaited<ReturnType<RoomStore["survey"]>>;
type RoomResponse = { data: object; afterAck?: () => void };
type CloseReason = "expired" | "empty" | "ended" | "removed" | "left";

interface RoomClientEvents {
  "room:join": Listener;
  "room:leave": Listener;
  "room:lock": Listener;
  "room:remove": Listener;
  "room:extend": Listener;
  "room:end": Listener;
  "message:send": Listener;
  "typing:start": Listener;
  "typing:stop": Listener;
}
interface RoomServerEvents {
  "room:state": (state: RoomState) => void;
  "room:closed": (event: { reason: CloseReason }) => void;
  "message:ack": (event: {
    clientMsgId: string;
    serverId: string;
    createdAt: string;
  }) => void;
  "message:new": (message: RoomMessage) => void;
  "typing:update": (event: {
    roomCode: string;
    guestId: string;
    state: "start" | "stop";
  }) => void;
  error: (error: Failure) => void;
}
interface RoomData {
  guest: GuestIdentity;
  expiresAt: number;
}
const scope = (code: string) => `room:${code}`;
const memberScope = (code: string, id: string) => `${scope(code)}:guest:${id}`;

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
  const namespace = io.of("/room") as unknown as Namespace<
    RoomClientEvents,
    RoomServerEvents,
    Record<string, never>,
    RoomData
  >;

  function closeSockets(target: string, reason: CloseReason) {
    const recipients = namespace.in(target);
    recipients.emit("room:closed", { reason });
    recipients.disconnectSockets();
  }

  // Keep store writes and their local fan-out ordered for each room.
  const pending = new Map<string, Promise<void>>();
  function serial<Result>(code: string, action: () => Promise<Result>) {
    const result = (pending.get(code) ?? Promise.resolve()).then(action);
    const barrier = result.then(
      () => {},
      () => {},
    );
    pending.set(code, barrier);
    void barrier.then(() => {
      if (pending.get(code) === barrier) pending.delete(code);
    });
    return result;
  }

  const snapshots = new Map<string, string>();
  function publish({ state, devices }: RoomView) {
    const { roomCode: code, members } = state;
    const version = JSON.stringify([
      state.expiresAt,
      state.locked,
      [...members].sort(),
    ]);
    if (snapshots.get(code) === version || !devices.length) return;
    if (namespace.adapter.rooms.has(scope(code))) snapshots.set(code, version);
    // Each replica surveys its own connections and sends state to those tabs.
    namespace.local.to(devices).emit("room:state", state);
  }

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
      await serial(guest.roomCode, () => rooms.attach(guest, socket.id));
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
    void serial(code, async () => {
      await socket.join([scope(code), memberScope(code, guest.guestId)]);
      const view = await rooms.survey(code, guest, device);
      socket.emit("room:state", view.state);
      publish(view);
    }).catch(() => socket.disconnect());

    const expiry = setTimeout(
      () => socket.disconnect(),
      Math.max(0, expiresAt - Date.now()),
    );
    function onPacket(packet: { type: string }) {
      if (
        packet.type === "pong" &&
        socket.connected &&
        Date.now() < expiresAt
      ) {
        void serial(code, () => rooms.touch(guest, device)).catch(
          (error: unknown) => {
            if (error instanceof RoomError) closeSockets(device, "expired");
          },
        );
      }
    }
    socket.conn.on("packet", onPacket);
    socket.once("disconnect", () => {
      clearTimeout(expiry);
      socket.conn.off("packet", onPacket);
      const cleanup = serial(code, () => rooms.detach(guest, device)).catch(
        () => {},
      );
      drain?.trackCleanup(cleanup);
    });

    function handle<Input extends { roomCode: string }>(
      schema: z.ZodType<Input>,
      execute: (input: Input) => Promise<RoomResponse>,
    ): Listener {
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
          await serial(code, async () => {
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
    }

    async function control(
      action: "leave" | "lock" | "remove" | "extend" | "end",
      data?: string,
    ) {
      const result = await rooms.control(guest, device, action, data);
      if (!result.state) {
        const reason = result.reason ?? "expired";
        return {
          data: { reason },
          afterAck: () => {
            closeSockets(scope(code), reason);
            snapshots.delete(code);
          },
        };
      }
      const view = { state: result.state, devices: result.devices };
      return {
        data: { state: view.state },
        afterAck: () => {
          if (action === "remove" && data)
            closeSockets(memberScope(code, data), "removed");
          if (action === "leave")
            closeSockets(memberScope(code, guest.guestId), "left");
          publish(view);
        },
      };
    }

    function typing(state: "start" | "stop") {
      return handle(roomInput, async () => {
        const current = await rooms.survey(code, guest, device);
        return {
          data: {},
          afterAck: () => {
            if (current.devices.length)
              socket.to(current.devices).emit("typing:update", {
                roomCode: code,
                guestId: guest.guestId,
                state,
              });
          },
        };
      });
    }

    socket.on("typing:start", typing("start"));
    socket.on("typing:stop", typing("stop"));
    socket.on(
      "room:join",
      handle(roomInput, async () => ({
        data: await rooms.history(guest, device),
      })),
    );
    socket.on(
      "room:leave",
      handle(roomInput, () => control("leave")),
    );
    socket.on(
      "room:lock",
      handle(lockInput, ({ locked }) => control("lock", locked ? "1" : "0")),
    );
    socket.on(
      "room:remove",
      handle(removeInput, ({ guestId }) => control("remove", guestId)),
    );
    socket.on(
      "room:extend",
      handle(extendInput, ({ seconds }) =>
        control("extend", String(seconds * 1000)),
      ),
    );
    socket.on(
      "room:end",
      handle(roomInput, () => control("end")),
    );
    socket.on(
      "message:send",
      handle(sendInput, async ({ clientMsgId, body }) => {
        const finishDelivery = metrics?.startDelivery("room");
        const { message, inserted, devices } = await rooms.send(guest, device, {
          clientMsgId,
          body,
        });
        if (inserted) metrics?.messageStored("room");
        const ack = {
          clientMsgId,
          serverId: message.id,
          createdAt: message.createdAt,
        };
        return {
          data: ack,
          afterAck: () => {
            socket.emit("message:ack", ack);
            if (inserted && devices.length) {
              namespace.to(devices).emit("message:new", message);
              finishDelivery?.();
            }
          },
        };
      }),
    );
  });

  let checking = false;
  async function sweep() {
    if (checking || (!namespace.sockets.size && !snapshots.size)) return;
    checking = true;
    try {
      const active = new Map<string, Map<string, string>>();
      for (const {
        id,
        data: { guest },
      } of namespace.sockets.values()) {
        const devices = active.get(guest.roomCode) ?? new Map<string, string>();
        devices.set(id, guest.guestId);
        active.set(guest.roomCode, devices);
      }
      for (const code of snapshots.keys())
        if (!active.has(code)) snapshots.delete(code);
      // Run one background read at a time so Redis retains capacity for requests.
      for (const [code, devices] of active) {
        if (pending.has(code)) continue;
        await serial(code, async () => {
          try {
            const view = await rooms.survey(code);
            const valid = new Set(view.devices);
            for (const [id, guestId] of devices) {
              if (!valid.has(id))
                closeSockets(
                  id,
                  view.state.members.includes(guestId) ? "expired" : "removed",
                );
            }
            publish(view);
          } catch (error) {
            if (error instanceof RoomError && error.code === "closed")
              closeSockets(scope(code), "expired");
          }
        });
      }
    } finally {
      checking = false;
    }
  }

  const timer = setInterval(() => void sweep(), 500);
  timer.unref();
  io.httpServer.once("close", () => clearInterval(timer));
}
