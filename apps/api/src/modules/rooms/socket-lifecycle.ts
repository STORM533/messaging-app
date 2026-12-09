import { z } from "zod";
import type { Drain } from "../../infrastructure/drain.js";
import {
  roomInput,
  type CloseReason,
  type HandleRoomEvent,
  type RoomNamespace,
  type RoomSocket,
} from "./socket-events.js";
import { RoomError, type RoomStore } from "./store.js";

const lockInput = roomInput.extend({ locked: z.boolean() });
const removeInput = roomInput.extend({ guestId: z.uuidv4() });
const extendInput = roomInput.extend({ seconds: z.int().min(1).max(86400) });
type RoomView = Awaited<ReturnType<RoomStore["survey"]>>;
const scope = (code: string) => `room:${code}`;
const memberScope = (code: string, id: string) => `${scope(code)}:guest:${id}`;

export function createRoomLifecycle(
  namespace: RoomNamespace,
  rooms: RoomStore,
  drain?: Drain,
) {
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

  function connect(socket: RoomSocket, handle: HandleRoomEvent) {
    const { guest, expiresAt } = socket.data;
    const code = guest.roomCode;
    const device = socket.id;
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
  }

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

  return { serial, connect, sweep };
}
