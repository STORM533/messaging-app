import { expect, vi, it, beforeEach, afterEach } from "vitest";
const mock = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../../src/api/client", () => ({
  request: mock.request,
  ApiError: Error,
}));
beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  vi.useFakeTimers();
  mock.request.mockReset();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: (_key: string, fn: () => unknown) => Promise.resolve().then(fn),
    },
  });
});
afterEach(() => vi.useRealTimers());
function fixture(id: string) {
  return [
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
}
it("refuses to send the old tab’s request under a replacement account", async () => {
  const session = await import("../../src/account/session");
  let account = "a";
  mock.request.mockImplementation(async (path) =>
    path === "/auth/refresh"
      ? { accessToken: fixture(account) }
      : { id: account },
  );
  const displayed = await session.currentProfile();
  expect(displayed?.id).toBe("a");
  account = "b";
  vi.advanceTimersByTime(900000);
  await expect(session.accountRequest("/chats")).rejects.toThrow();
  expect(mock.request.mock.calls.some(([path]) => path === "/chats")).toBe(
    false,
  );
  expect(
    mock.request.mock.calls.filter(([path]) => path === "/me").length,
  ).toBe(1);
});
it("clears access on logout failure and retries revocation across reloads", async () => {
  const session = await import("../../src/account/session");
  mock.request
    .mockResolvedValueOnce({ accessToken: fixture("a") })
    .mockRejectedValueOnce(new Error("offline"));
  await session.accessToken();
  await expect(session.signOut()).rejects.toThrow("offline");
  expect(await session.accessToken()).toBeUndefined();
  vi.resetModules();
  const reload = await import("../../src/account/session");
  expect(reload.logoutPending()).toBe(true);
  expect(await reload.accessToken()).toBeUndefined();
  expect(mock.request.mock.calls).toHaveLength(2);
  mock.request
    .mockResolvedValueOnce({ accessToken: fixture("a") })
    .mockResolvedValueOnce(undefined);
  await reload.signOut();
  expect(mock.request).toHaveBeenLastCalledWith(
    "/auth/logout",
    "POST",
    fixture("a"),
  );
  expect(reload.logoutPending()).toBe(false);
});
