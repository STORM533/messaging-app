import type { Namespace, Socket } from "socket.io";
import { z } from "zod";
import type { GuestIdentity } from "../auth/tokens.js";
import { roomCode, type RoomState, type RoomStore } from "./store.js";

export const roomInput = z.strictObject({ roomCode });

export type Failure = {
  ok: false;
  code: string;
  message: string;
  retryAfter?: number;
};
type Listener = (input: unknown, reply?: (value: object) => void) => void;
type RoomMessage = Awaited<ReturnType<RoomStore["send"]>>["message"];
type RoomResponse = { data: object; afterAck?: () => void };
export type CloseReason = "expired" | "empty" | "ended" | "removed" | "left";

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

export type RoomNamespace = Namespace<
  RoomClientEvents,
  RoomServerEvents,
  Record<string, never>,
  RoomData
>;
export type RoomSocket = Socket<
  RoomClientEvents,
  RoomServerEvents,
  Record<string, never>,
  RoomData
>;

export type HandleRoomEvent = <Input extends { roomCode: string }>(
  schema: z.ZodType<Input>,
  execute: (input: Input) => Promise<RoomResponse>,
) => Listener;
