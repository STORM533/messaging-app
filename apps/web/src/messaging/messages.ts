import type { Socket } from "socket.io-client";
import { describeFailure } from "../api/client";

export interface Message {
  revision?: number;
  id: string;
  createdAt: string;
  sequence: number;
  clientMsgId: string;
  body: string;
}

export interface Draft {
  clientMsgId: string;
  body: string;
}

export type Result<Value extends object = Record<never, never>> =
  (Value & { ok: true }) | { ok: false; code: string; retryAfter?: number };

export class SocketFailure extends Error {
  constructor(
    readonly code: string,
    readonly retryAfter?: number,
  ) {
    super(describeFailure({ code, retryAfter }));
  }
}

export async function call<Value extends object>(
  socket: Socket,
  event: string,
  payload: object,
) {
  const result = (await socket
    .timeout(4000)
    .emitWithAck(event, payload)) as Result<Value>;
  if (!result.ok) throw new SocketFailure(result.code, result.retryAfter);
  return result;
}

export function mergeMessages<Item extends Message>(
  previous: Item[],
  incoming: Item[],
) {
  const byId = new Map(previous.map((message) => [message.id, message]));
  for (const message of incoming) {
    const current = byId.get(message.id);
    if (!current || (message.revision ?? 0) >= (current.revision ?? 0))
      byId.set(message.id, message);
  }
  return [...byId.values()].sort(
    (left, right) => left.sequence - right.sequence,
  );
}
