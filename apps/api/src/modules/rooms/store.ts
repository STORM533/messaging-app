import { randomInt, randomUUID } from "node:crypto";
import type { RedisClientType } from "redis";
import { z } from "zod";
import {
  guestLifetime,
  type AppTokens,
  type GuestIdentity,
} from "../auth/tokens.js";
import { roomScript } from "./room-script.js";

export const roomCode = z.string().regex(/^[A-Z2-7]{8}$/);
const roomKeyPrefix = "room:";
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const roomMessage = z.object({
  id: z.uuidv4(),
  roomCode,
  guestId: z.uuidv4(),
  guestNumber: z.int().positive().optional(),
  clientMsgId: z.string(),
  body: z.string(),
  createdAt: z.iso.datetime(),
  sequence: z.int().positive(),
});

const reply = z.tuple([
  z.literal("ok"),
  z.string(),
  z.string(),
  z.enum(["0", "1"]),
  z.array(z.string()),
  z.array(z.string()),
  z.string(),
  z.union([z.literal(0), z.literal(1)]),
  z.array(z.string()),
  z.array(z.int().positive()),
]);
const errorCodes = z.enum([
  "collision",
  "closed",
  "locked",
  "full",
  "unauthorized",
  "forbidden",
  "invalid_guest",
  "message_id_conflict",
]);

export class RoomError extends Error {
  constructor(readonly code: z.infer<typeof errorCodes>) {
    super(code);
  }
}

function newCode() {
  let code = "";
  for (let index = 0; index < 8; index++) {
    code += alphabet.charAt(randomInt(alphabet.length));
  }
  return code;
}

type Action =
  | "create"
  | "admit"
  | "rejoin"
  | "inspect"
  | "view"
  | "attach"
  | "touch"
  | "detach"
  | "leave"
  | "lock"
  | "remove"
  | "extend"
  | "end"
  | "send"
  | "history";

export interface RoomState {
  roomCode: string;
  hostGuestId: string;
  expiresAt: number;
  locked: boolean;
  members: string[];
  guestNumbers: Record<string, number>;
}

export function createRoomStore(
  redis: Pick<RedisClientType, "eval">,
  tokens: AppTokens,
  lifetimeMs: number,
  leaseMs = 30_000,
) {
  async function run(
    code: string,
    action: Action,
    guestId = "",
    device = "",
    data = "",
  ) {
    const key = roomKeyPrefix + code;
    const raw: unknown = await redis.eval(roomScript, {
      keys: [key, key + ":members", key + ":msgs"],
      arguments: [action, guestId, device, data, String(leaseMs)],
    });
    const parsed = reply.safeParse(raw);
    if (parsed.success) {
      const [
        ,
        hostGuestId,
        expires,
        locked,
        members,
        history,
        message,
        inserted,
        devices,
        guestNumbers,
      ] = parsed.data;
      if (members.length !== guestNumbers.length)
        throw new Error("Invalid room guest numbering");
      const state: RoomState = {
        roomCode: code,
        hostGuestId,
        expiresAt: Number(expires),
        locked: locked === "1",
        members,
        guestNumbers: Object.fromEntries(
          guestNumbers.map((number, index) => [members[index], number]),
        ),
      };
      return { state, history, message, inserted, devices };
    }
    const ended = z.tuple([z.enum(["ended", "empty"])]).safeParse(raw);
    if (ended.success) return { reason: ended.data[0] };
    const error = z.tuple([errorCodes]).safeParse(raw);
    if (error.success) throw new RoomError(error.data[0]);
    throw new Error("Invalid room storage response");
  }

  async function stateFor(
    code: string,
    action: Action,
    guestId?: string,
    device?: string,
    data?: string,
  ) {
    const result = await run(code, action, guestId, device, data);
    if (!result.state) throw new RoomError("closed");
    return result.state;
  }

  async function survey(code: string, guest?: GuestIdentity, device?: string) {
    const result = await run(
      code,
      guest ? "view" : "inspect",
      guest?.guestId,
      device,
    );
    if (!result.state) throw new RoomError("closed");
    return { state: result.state, devices: result.devices };
  }

  async function admit(
    code: string,
    action: "create" | "admit" | "rejoin",
    guest?: GuestIdentity,
  ) {
    const identity = guest ?? { roomCode: code, guestId: randomUUID() };
    const token = await tokens.issueGuest(
      identity,
      new Date(Date.now() + guestLifetime * 1000),
    );
    const state = await stateFor(
      code,
      action,
      identity.guestId,
      "",
      String(lifetimeMs),
    );
    return { ...state, guestId: identity.guestId, guestToken: token };
  }

  async function create() {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        return await admit(newCode(), "create");
      } catch (error) {
        if (!(error instanceof RoomError && error.code === "collision"))
          throw error;
      }
    }
    throw new Error("Could not allocate a room code");
  }

  return {
    create,
    join: (code: string, guest?: GuestIdentity) =>
      admit(code, guest ? "rejoin" : "admit", guest),
    inspect: (code: string) => stateFor(code, "inspect"),
    verify: (guest: GuestIdentity) =>
      stateFor(guest.roomCode, "rejoin", guest.guestId),
    survey,
    attach: (guest: GuestIdentity, device: string) =>
      stateFor(guest.roomCode, "attach", guest.guestId, device),
    touch: (guest: GuestIdentity, device: string) =>
      stateFor(guest.roomCode, "touch", guest.guestId, device),
    detach: (guest: GuestIdentity, device: string) =>
      stateFor(guest.roomCode, "detach", guest.guestId, device),
    control: (
      guest: GuestIdentity,
      device: string,
      action: "lock" | "remove" | "extend" | "end" | "leave",
      data = "",
    ) => run(guest.roomCode, action, guest.guestId, device, data),
    async history(guest: GuestIdentity, device: string) {
      const result = await run(
        guest.roomCode,
        "history",
        guest.guestId,
        device,
      );
      if (!result.state) throw new RoomError("closed");
      return {
        state: result.state,
        messages: result.history.map((entry) =>
          roomMessage.parse(JSON.parse(entry)),
        ),
      };
    },
    async send(
      guest: GuestIdentity,
      device: string,
      input: { clientMsgId: string; body: string },
    ) {
      const payload = {
        id: randomUUID(),
        roomCode: guest.roomCode,
        guestId: guest.guestId,
        createdAt: new Date().toISOString(),
        ...input,
      };
      const result = await run(
        guest.roomCode,
        "send",
        guest.guestId,
        device,
        JSON.stringify(payload),
      );
      if (!result.state) throw new RoomError("closed");
      return {
        state: result.state,
        message: roomMessage.parse(JSON.parse(result.message)),
        inserted: result.inserted === 1,
        devices: result.devices,
      };
    },
  };
}

export type RoomStore = ReturnType<typeof createRoomStore>;

export function createActiveRoomCount(redis: RedisClientType) {
  let pending: Promise<number> | undefined;

  async function count() {
    if (!redis.isReady) return NaN;
    // SCAN can repeat keys during resize. Bound the work and expose an unknown
    // value if a full pass cannot finish within the scrape budget.
    const keys = new Set<string>();
    const scan = redis.withAbortSignal(AbortSignal.timeout(750)).scanIterator({
      MATCH: roomKeyPrefix + "[A-Z2-7]".repeat(8),
      TYPE: "hash",
      COUNT: 250,
    });
    let pages = 0;
    for await (const page of scan) {
      for (const key of page) keys.add(key);
      if (++pages > 64 || keys.size > 10_000) return NaN;
    }
    return keys.size;
  }

  return () =>
    (pending ??= count()
      .catch(() => NaN)
      .finally(() => {
        pending = undefined;
      }));
}
