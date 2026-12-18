import { render, screen, act, fireEvent } from "@testing-library/react";
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { Room } from "../../src/rooms/ActiveRoom";
import { Conversation } from "../../src/chats/Conversation";
import { Chats } from "../../src/chats/ChatsScreen";
import type { Socket } from "socket.io-client";
import { ApiError } from "../../src/api/client";
const mock = vi.hoisted(() => ({
  io: vi.fn(),
  accountRequest: vi.fn(),
  accessToken: vi.fn(),
}));
vi.mock("socket.io-client", () => ({ io: mock.io }));
vi.mock("../../src/account/session", () => mock);
let sock: ReturnType<typeof makeSocket>;
function makeSocket() {
  const handlers: Record<string, (arg?: unknown) => void> = {};
  const s = {
    on: (ev: string, fn: (arg?: unknown) => void) => (handlers[ev] = fn),
    off: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    removeAllListeners: vi.fn(),
    connected: true,
    active: false,
    timeout: () => s,
    emitWithAck: vi.fn(),
    volatile: { emit: vi.fn() },
    fire: (event: string, arg?: unknown) => handlers[event]?.(arg),
  };
  return s;
}
const profile = {
  id: "me",
  email: "fixture@example.test",
  displayName: "Alice",
};
const chat = {
  id: "chat",
  type: "direct" as const,
  name: null,
  members: ["me", "peer"],
  createdBy: "me",
  unreadCount: 0,
};
function message(n: number) {
  return {
    id: "m" + n,
    chatId: "chat",
    sequence: n,
    body: "body " + n,
    senderId: "me",
    guestId: "me",
    clientMsgId: "c" + n,
    createdAt: new Date().toISOString(),
  };
}
function seat() {
  return {
    roomCode: "ABCDEFGH",
    guestId: "me",
    hostGuestId: "me",
    guestToken: "fixture",
    members: ["me"],
    expiresAt: Date.now() + 40000,
    locked: false,
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  sock = makeSocket();
  mock.io.mockReturnValue(sock);
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  });
  Object.defineProperty(HTMLDialogElement.prototype, "show", {
    configurable: true,
    value: vi.fn(),
  });
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function () {
      this.open = true;
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
});
it("hides expired guest history and drafts offline until a confirmed extension", async () => {
  const state = seat();
  sock.emitWithAck.mockResolvedValue({
    ok: true,
    state,
    messages: [message(1)],
  });
  render(<Room seat={state} leave={vi.fn()} />);
  await act(async () => sock.fire("connect"));
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
    target: { value: "draft" },
  });
  sock.connected = false;
  await act(async () => sock.fire("disconnect", "transport close"));
  await act(async () => vi.advanceTimersByTimeAsync(45000));
  expect(screen.getByText("This room has expired.")).toBeVisible();
  expect(screen.queryByText("body 1")).toBeNull();
  expect(screen.queryByDisplayValue("draft")).toBeNull();
  sock.connected = true;
  sock.emitWithAck.mockResolvedValue({
    ok: true,
    state: seat(),
    messages: [message(2)],
  });
  await act(async () => sock.fire("connect"));
  expect(screen.getByText("body 2")).toBeVisible();
  expect(screen.queryByText("body 1")).toBeNull();
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("");
});

it("bounds retries after join timeout and permits manual recovery on the same socket", async () => {
  sock.emitWithAck.mockRejectedValue(new Error("timeout"));
  render(<Room seat={seat()} leave={vi.fn()} />);
  await act(async () => sock.fire("connect"));
  await act(async () => vi.advanceTimersByTimeAsync(20000));
  expect(sock.emitWithAck).toHaveBeenCalledTimes(4);
  expect(sock.connect).toHaveBeenCalledTimes(1);
  sock.emitWithAck.mockResolvedValue({ ok: true, state: seat(), messages: [] });
  await act(async () => {
    fireEvent.click(screen.getByText("Retry join"));
  });
  expect(screen.getByRole("textbox", { name: "Message" })).toBeEnabled();
});

it("respects the refresh retry delay without submitting an empty credential", async () => {
  mock.accessToken
    .mockRejectedValueOnce(new ApiError(429, "rate_limited", 5))
    .mockResolvedValue("fixture");
  mock.accountRequest.mockResolvedValue({ chats: [] });
  render(<Chats profile={profile} />);
  const cb = vi.fn();
  const auth = mock.io.mock.calls[0]![1].auth;
  await act(async () => {
    auth(cb);
  });
  expect(cb).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(4999));
  expect(sock.connect).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(sock.connect).toHaveBeenCalledTimes(2);
  await act(async () => {
    auth(cb);
  });
  expect(cb).toHaveBeenCalledWith({ token: "fixture" });
  await act(async () => sock.fire("connect_error", new Error("unauthorized")));
  await act(async () => vi.advanceTimersByTimeAsync(20000));
  expect(sock.connect).toHaveBeenCalledTimes(2);
});

function history(messages = [message(1)], mutationCount = 0, blocked = false) {
  return { messages, mutationCount, blocked, receipts: [], nextCursor: null };
}

async function openChat(blocked = false) {
  await act(async () => {
    render(
      <Conversation
        chat={{ ...chat, blocked, blockedByMe: blocked }}
        gateway={sock as unknown as Socket}
        profile={profile}
        refresh={vi.fn()}
        updateBlock={vi.fn()}
      />,
    );
  });
}
function response(event: string, mutationCount = 0) {
  if (event === "message:resume")
    return { ok: true, ...history([], mutationCount) };
  return { ok: true, members: [], mutationCount };
}
it("checks revisions without a sequence gap and repairs a missed deletion on an older page", async () => {
  mock.accountRequest
    .mockResolvedValueOnce({ ...history([message(2)]), nextCursor: "m2" })
    .mockResolvedValueOnce(history());
  let version = 0;
  sock.emitWithAck.mockImplementation(async (event: string) =>
    response(event, version),
  );
  await openChat();
  await act(async () => {
    fireEvent.click(screen.getByText("Load earlier messages"));
  });
  expect(screen.getByText("body 1")).toBeVisible();
  version = 1;
  const deleted = {
    ...message(1),
    revision: 1,
    deletedAt: new Date().toISOString(),
    body: "Message deleted",
  };
  mock.accountRequest
    .mockResolvedValueOnce({
      ...history([message(3), message(2)], 1),
      nextCursor: "m2",
    })
    .mockResolvedValueOnce(history([deleted], 1));
  await act(async () => sock.fire("message:new", message(3)));
  await act(async () => vi.advanceTimersByTimeAsync(20000));
  expect(screen.queryByText("body 1")).toBeNull();
  expect(screen.getByText("Message deleted")).toBeVisible();
  expect(mock.accountRequest).toHaveBeenCalledTimes(4);
});

it("keeps the correction separate until the author reviews a conflict", async () => {
  const latest = { ...message(1), body: "new text", revision: 1 };
  mock.accountRequest
    .mockResolvedValueOnce(history())
    .mockResolvedValue(history([latest], 1));
  let attempts = 0;
  sock.emitWithAck.mockImplementation(async (event: string) => {
    if (event !== "message:edit") return response(event);
    if (!attempts++) return { ok: false, code: "revision_conflict" };
    return { ok: true, message: { ...latest, revision: 2, body: "my draft" } };
  });
  await openChat();
  fireEvent.click(screen.getByText("Edit"));
  fireEvent.change(screen.getByRole("textbox", { name: "Message text" }), {
    target: { value: "my draft" },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Save changes"));
  });
  expect(screen.getByDisplayValue("my draft")).toBeVisible();
  expect(screen.getByText("Save changes")).toBeDisabled();
  fireEvent.click(screen.getByText("I reviewed the latest version"));
  await act(async () => {
    fireEvent.click(screen.getByText("Save changes"));
  });
  expect(
    sock.emitWithAck.mock.calls
      .filter(([event]) => event === "message:edit")
      .map(([, payload]) => payload.revision),
  ).toEqual([0, 1]);
});

it("retries the latest read cursor while visible and stops on success", async () => {
  mock.accountRequest.mockResolvedValue(
    history([{ ...message(1), senderId: "peer" }]),
  );
  let attempts = 0;
  sock.emitWithAck.mockImplementation(async (event: string) => {
    if (event === "message:read" && !attempts++)
      return { ok: false, code: "unavailable" };
    return response(event);
  });
  await openChat();
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(attempts).toBe(2);
});

it("sends no presence or receipt requests while blocked but still reconciles history", async () => {
  mock.accountRequest.mockResolvedValue(
    history([{ ...message(1), senderId: "peer" }], 0, true),
  );
  await openChat(true);
  await act(async () => vi.advanceTimersByTimeAsync(20000));
  expect(sock.emitWithAck).not.toHaveBeenCalled();
  expect(mock.accountRequest).toHaveBeenCalledWith(
    "/chats/chat/messages?limit=1",
  );
});
