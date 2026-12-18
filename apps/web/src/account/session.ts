import { ApiError, request } from "../api/client";

export interface Profile {
  id: string;
  displayName: string | null;
  email: string;
}

interface Session {
  token: string;
  expires: number;
  subject: string;
  family: string;
}

let access: Session | undefined;
let refreshing: Promise<string | undefined> | undefined;
let generation = 0;
let stopped = false;
let pendingFamily: string | undefined;
const logoutKey = "murmur-logout-pending";
const listeners = new Set<() => void>();

export function logoutPending() {
  try {
    return localStorage.getItem(logoutKey) !== null;
  } catch {
    return false;
  }
}

function invalidate() {
  access = undefined;
  stopped = true;
  generation++;
}

function notifyTabs(message: "signed-out" | { family: string }) {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel("messaging-session");
  channel.postMessage(message);
  channel.close();
}

function endSession() {
  invalidate();
  listeners.forEach((notify) => notify());
}

export function sessionChanges(onLogout: () => void) {
  listeners.add(onLogout);
  const channel =
    typeof BroadcastChannel === "undefined"
      ? undefined
      : new BroadcastChannel("messaging-session");
  if (channel)
    channel.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (
        data === "signed-out" ||
        (access &&
          data &&
          typeof data === "object" &&
          "family" in data &&
          data.family !== access.family)
      )
        endSession();
    };
  return () => {
    listeners.delete(onLogout);
    channel?.close();
  };
}

// Client consistency check only. The API verifies the signature and authorizes requests.
function session(token: string): Session {
  const encoded = token.split(".")[1] ?? "";
  const { sub, family, exp } = JSON.parse(
    atob(encoded.replaceAll("-", "+").replaceAll("_", "/")),
  ) as { sub?: string; family?: string; exp?: number };
  if (!sub || !family || !exp) throw new Error("Invalid session");
  return { token, subject: sub, family, expires: exp * 1000 };
}

async function renew() {
  try {
    const result = await request<{ accessToken: string }>(
      "/auth/refresh",
      "POST",
    );
    return session(result.accessToken);
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.status === 401 || error.status === 404)
    )
      return;
    throw error;
  }
}

export function accessToken() {
  if (stopped || logoutPending() || !navigator.locks)
    return Promise.resolve(undefined);
  if (access && access.expires > Date.now() + 30_000)
    return Promise.resolve(access.token);
  if (refreshing) return refreshing;
  const start = generation;
  refreshing = navigator.locks
    .request("messaging-refresh", async () => {
      if (start !== generation || logoutPending()) return;
      const next = await renew();
      if (start !== generation || logoutPending()) return;
      if (
        access &&
        (next?.subject !== access.subject || next.family !== access.family)
      ) {
        endSession();
        return;
      }
      access = next;
      return next?.token;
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
  const start = generation;
  const token = await accessToken();
  if (!token || start !== generation) throw new ApiError(401, "unauthorized");
  const result = await request<Result>(path, method, token, body);
  if (start !== generation) throw new ApiError(401, "unauthorized");
  return result;
}

export async function currentProfile() {
  const start = generation;
  const token = await accessToken();
  if (!token || start !== generation) return;
  const profile = await request<Profile>("/me", "GET", token);
  if (start !== generation || !access) return;
  if (profile.id !== access.subject) {
    endSession();
    return;
  }
  notifyTabs({ family: access.family });
  return profile;
}

export async function signOut() {
  const previous = access;
  invalidate();
  let family = previous?.family ?? pendingFamily;
  pendingFamily = family;
  try {
    family ??= localStorage.getItem(logoutKey) ?? undefined;
    if (family) localStorage.setItem(logoutKey, family);
  } catch {
    // The in-memory guard still stops this tab when storage is unavailable.
  }
  notifyTabs("signed-out");
  if (!navigator.locks) throw new Error("Session lock unavailable");
  await navigator.locks.request("messaging-refresh", async () => {
    // A retry can renew solely for revocation. Never cache this credential.
    const current =
      previous && previous.expires > Date.now() + 30_000
        ? previous
        : await renew();
    if (current && current.family === family)
      await request("/auth/logout", "POST", current.token);
    try {
      pendingFamily = undefined;
      localStorage.removeItem(logoutKey);
    } catch {
      // Storage may be disabled.
    }
  });
}
