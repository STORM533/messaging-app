import type { Metrics } from "../../infrastructure/metrics.js";
import { clientMessageId, messageBody } from "../messages/message-input.js";
import {
  roomInput,
  type HandleRoomEvent,
  type RoomSocket,
} from "./socket-events.js";
import type { RoomStore } from "./store.js";

const sendInput = roomInput.extend({
  clientMsgId: clientMessageId,
  body: messageBody,
});

export function registerRoomMessages(
  socket: RoomSocket,
  rooms: RoomStore,
  handle: HandleRoomEvent,
  metrics?: Pick<Metrics, "messageStored" | "startDelivery">,
) {
  const { guest } = socket.data;
  const code = guest.roomCode;
  const device = socket.id;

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
            socket.nsp.to(devices).emit("message:new", message);
            finishDelivery?.();
          }
        },
      };
    }),
  );
}
