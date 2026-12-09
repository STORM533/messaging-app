import { ApiError, request } from "../api/client";

export interface Profile {
  id: string;
  displayName: string | null;
  email: string;
}

let access: { token: string; expires: number } | undefined;
let refreshing: Promise<string | undefined> | undefined;
let sessionGeneration = 0;

function invalidate() {
  access = undefined;
  sessionGeneration++;
}

export function sessionChanges(onLogout: () => void) {
  if (typeof BroadcastChannel === "undefined") return () => {};
  const channel = new BroadcastChannel("messaging-session");
  channel.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data === "signed-out") {
      invalidate();
      onLogout();
    }
  };
  return () => channel.close();
}

function expiresAt(token: string) {
  const encoded = token.split(".")[1] ?? "";
  const payload = JSON.parse(
    atob(encoded.replaceAll("-", "+").replaceAll("_", "/")),
  ) as { exp?: number };
  return (payload.exp ?? 0) * 1000;
}

export function accessToken() {
  if (access && access.expires > Date.now() + 30_000)
    return Promise.resolve(access.token);
  if (refreshing) return refreshing;
  if (!navigator.locks) return Promise.resolve(undefined);
  const generation = sessionGeneration;
  refreshing = navigator.locks
    .request("messaging-refresh", async () => {
      if (generation !== sessionGeneration) return;
      try {
        const { accessToken: token } = await request<{ accessToken: string }>(
          "/auth/refresh",
          "POST",
        );
        if (generation !== sessionGeneration) return;
        access = { token, expires: expiresAt(token) };
        return token;
      } catch (error) {
        if (
          error instanceof ApiError &&
          (error.status === 401 || error.status === 404)
        )
          return;
        throw error;
      }
    })
    .finally(() => {
      refreshing = undefined;
    });
  return refreshing;
}

export async function accountRequest<Result>(
  path: string,
  method = "GET",
  body?: object,
) {
  const token = await accessToken();
  if (!token) throw new ApiError(401, "unauthorized");
  return request<Result>(path, method, token, body);
}

export async function currentProfile() {
  const token = await accessToken();
  return token ? request<Profile>("/me", "GET", token) : undefined;
}

export async function signOut() {
  const token = await accessToken();
  if (token && navigator.locks) {
    await navigator.locks.request("messaging-refresh", () =>
      request("/auth/logout", "POST", token),
    );
  }
  invalidate();
  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel("messaging-session");
    channel.postMessage("signed-out");
    channel.close();
  }
}
