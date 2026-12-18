import { it, vi, expect } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { App } from "../../src/App";
const mocks = vi.hoisted(() => ({ io: vi.fn(), request: vi.fn() }));
vi.mock("socket.io-client", () => ({ io: mocks.io }));
vi.mock("../../src/api/client", async (importOriginal) => ({
  ...(await importOriginal()),
  request: mocks.request,
}));
it("closes the previous account before rendering any replacement data", async () => {
  vi.useFakeTimers();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: (_key: string, fn: () => unknown) => Promise.resolve().then(fn),
    },
  });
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
    value: function () {
      this.open = true;
    },
  });
  const listeners: Record<string, () => void> = {};
  mocks.io.mockReturnValue({
    connect: vi.fn(),
    disconnect: vi.fn(),
    removeAllListeners: vi.fn(),
    on: (event: string, fn: () => void) => (listeners[event] = fn),
  });
  let user = "A";
  const tokenFor = (id: string) =>
    [
      "fixture",
      btoa(
        JSON.stringify({
          sub: id,
          family: "family-" + id,
          exp: Math.floor(Date.now() / 1000) + 900,
        }),
      ),
      "local",
    ].join(".");
  const clients = new Map<string, string>();
  mocks.request.mockImplementation(async (path, method, token) => {
    if (path === "/auth/refresh") {
      const accessToken = tokenFor(user);
      clients.set(accessToken, user);
      return { accessToken };
    }
    const id = clients.get(token);
    if (!id) throw Error("unexpected fixture");
    if (path === "/me")
      return {
        id,
        displayName: "Profile " + id,
        email: "example@example.test",
      };
    if (path === "/chats")
      return {
        chats: [
          {
            id: "group" + id,
            type: "group",
            members: [id, "peer"],
            name: "Group for " + id,
            createdBy: id,
            unreadCount: 0,
          },
        ],
      };
    throw Error("unexpected request");
  });
  try {
    await act(async () => {
      render(<App />);
    });
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(screen.getByText("Profile A")).toBeVisible();
    expect(screen.getByText("Group for A")).toBeVisible();
    user = "B";
    await act(async () => vi.advanceTimersByTimeAsync(900000));
    await act(async () => {
      listeners.connect!();
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(screen.queryByText("Profile A")).toBeNull();
    expect(screen.queryByText("Group for B")).toBeNull();
    expect(screen.getByText("Continue with Google")).toBeVisible();
    expect(screen.queryByText("Group for A")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
