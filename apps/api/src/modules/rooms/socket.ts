import { decodeJwt } from "jose";
import type { Namespace, Server } from "socket.io";
import { z } from "zod";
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
type Failure = { ok: false; code: string; message: string };
type Listener = (input: unknown, reply?: (value: object) => void) => void;
type RoomMessage = Awaited<ReturnType<RoomStore["send"]>>["message"];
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

  const snapshots = new Map<string, string>();
  function publish(state: RoomState) {
    const { roomCode: code, members } = state;
    const version = JSON.stringify([
      state.expiresAt,
      state.locked,
      [...members].sort(),
    ]);
    if (snapshots.get(code) === version) return;
    if (namespace.adapter.rooms.has(scope(code))) snapshots.set(code, version);
    namespace
      .to(members.map((id) => memberScope(code, id)))
      .emit("room:state", state);
  }

  namespace.use(async (socket, next) => {
    try {
      const input = handshake.safeParse(socket.handshake.auth);
      const guest = input.success
        ? await tokens.readGuest(input.data.token)
        : undefined;
      const expires =
        guest && input.success ? decodeJwt(input.data.token).exp : undefined;
      if (!guest || typeof expires !== "number") {
        next(new Error("unauthorized"));
        return;
      }
      await rooms.attach(guest, socket.id);
      socket.data = { guest, expiresAt: expires * 1000 };
      next();
    } catch (error) {
      next(new Error(error instanceof RoomError ? error.code : "unavailable"));
    }
  });

  namespace.on("connection", (socket) => {
    const { guest, expiresAt } = socket.data;
    const code = guest.roomCode;
    const device = socket.id;
    void Promise.resolve(
      socket.join([scope(code), memberScope(code, guest.guestId)]),
    )
      .then(async () => {
        const state = await rooms.inspect(code);
        if (state.members.includes(guest.guestId)) {
          socket.emit("room:state", state);
          publish(state);
        } else socket.disconnect();
      })
      .catch(() => socket.disconnect());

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
        void rooms.touch(guest, device).catch((error: unknown) => {
          if (error instanceof RoomError) {
            closeSockets(
              memberScope(code, guest.guestId),
              error.code === "closed" ? "expired" : "removed",
            );
          }
        });
      }
    }
    socket.conn.on("packet", onPacket);
    socket.once("disconnect", () => {
      clearTimeout(expiry);
      socket.conn.off("packet", onPacket);
      void rooms.detach(guest, device).catch(() => {});
    });

    function handle<Input extends { roomCode: string }>(
      schema: z.ZodType<Input>,
      execute: (input: Input) => Promise<object>,
    ): Listener {
      return async (input, reply) => {
        const parsed = schema.safeParse(input);
        try {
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
          const result = await execute(parsed.data);
          if (typeof reply === "function") reply({ ok: true, ...result });
        } catch (error) {
          const failure: Failure = {
            ok: false,
            code: error instanceof RoomError ? error.code : "unavailable",
            message: "Room request could not be completed",
          };
          if (typeof reply === "function") reply(failure);
          else socket.emit("error", failure);
        }
      };
    }

    async function control(
      action: "leave" | "lock" | "remove" | "extend" | "end",
      data?: string,
    ) {
      const result = await rooms.control(guest, device, action, data);
      // Queue the disconnect after the command acknowledgement is sent.
      setImmediate(() => {
        if (!result.state) {
          closeSockets(scope(code), result.reason ?? "expired");
          snapshots.delete(code);
          return;
        }
        if (action === "remove" && data)
          closeSockets(memberScope(code, data), "removed");
        if (action === "leave")
          closeSockets(memberScope(code, guest.guestId), "left");
        publish(result.state);
      });
      return result.state ? { state: result.state } : { reason: result.reason };
    }

    function typing(state: "start" | "stop") {
      return handle(roomInput, async () => {
        const current = await rooms.view(guest, device);
        socket
          .to(current.members.map((id) => memberScope(code, id)))
          .emit("typing:update", {
            roomCode: code,
            guestId: guest.guestId,
            state,
          });
        return {};
      });
    }

    socket.on("typing:start", typing("start"));
    socket.on("typing:stop", typing("stop"));
    socket.on(
      "room:join",
      handle(roomInput, () => rooms.history(guest, device)),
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
        const { message, inserted } = await rooms.send(guest, device, {
          clientMsgId,
          body,
        });
        const ack = {
          clientMsgId,
          serverId: message.id,
          createdAt: message.createdAt,
        };
        socket.emit("message:ack", ack);
        if (inserted) {
          // Acceptance is independent of live delivery. History retains the write.
          void rooms
            .inspect(code)
            .then((state) => {
              namespace
                .to(state.members.map((id) => memberScope(code, id)))
                .emit("message:new", message);
            })
            .catch(() => {});
        }
        return ack;
      }),
    );
  });

  let checking = false;
  const timer = setInterval(() => {
    if (checking || (!namespace.sockets.size && !snapshots.size)) return;
    checking = true;
    const active = new Map<string, Set<string>>();
    for (const {
      data: { guest },
    } of namespace.sockets.values()) {
      const ids = active.get(guest.roomCode) ?? new Set<string>();
      ids.add(guest.guestId);
      active.set(guest.roomCode, ids);
    }
    for (const code of snapshots.keys())
      if (!active.has(code)) snapshots.delete(code);
    void Promise.all(
      [...active].map(async ([code, ids]) => {
        try {
          const state = await rooms.inspect(code);
          for (const id of ids) {
            if (!state.members.includes(id))
              closeSockets(memberScope(code, id), "removed");
          }
          publish(state);
        } catch (error) {
          if (error instanceof RoomError && error.code === "closed")
            closeSockets(scope(code), "expired");
        }
      }),
    ).finally(() => {
      checking = false;
    });
  }, 500);
  timer.unref();
  io.httpServer.once("close", () => clearInterval(timer));
}
