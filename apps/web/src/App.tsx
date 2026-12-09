import { Dialog } from "./ui/Dialog";
import { useCallback, useEffect, useRef, useState } from "react";
import { problem } from "./api/client";
import { Chats } from "./chats/ChatsScreen";
import { Rooms } from "./rooms/RoomsScreen";
import {
  accountRequest,
  currentProfile,
  sessionChanges,
  signOut,
  type Profile,
} from "./account/session";

export function App() {
  const [mode, setMode] = useState<"chat" | "rooms">(() =>
    new URLSearchParams(location.search).has("room") ? "rooms" : "chat",
  );
  const [theme, setTheme] = useState<"auto" | "light" | "dark">(
    () => (localStorage.getItem("murmur-theme") as "light" | "dark") || "auto",
  );
  const [profile, setProfile] = useState<Profile>();
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [logoutState, setLogoutState] = useState<"idle" | "pending" | "failed">(
    "idle",
  );
  const generation = useRef(0);
  const [error, setError] = useState("");

  const showLogin = useCallback(() => {
    generation.current++;
    setProfile(undefined);
    setEditing(false);
    setName("");
    setSaving(false);
    setLoading(false);
    setMode("chat");
    setError("");
  }, []);

  useEffect(() => {
    let active = true;
    const initialGeneration = generation.current;
    const unsubscribe = sessionChanges(() => {
      showLogin();
      setLogoutState("idle");
    });
    void currentProfile()
      .then(
        (value) => {
          if (active && generation.current === initialGeneration)
            setProfile(value);
        },
        (failure: unknown) => {
          if (active && generation.current === initialGeneration)
            setError(problem(failure));
        },
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [showLogin]);

  async function logout() {
    showLogin();
    setLogoutState("pending");
    const version = generation.current;
    try {
      await signOut();
      if (version === generation.current) setLogoutState("idle");
    } catch (failure) {
      if (version === generation.current) {
        setLogoutState("failed");
        setError("Couldn’t confirm sign-out. " + problem(failure));
      }
    }
  }

  async function saveName(event: React.FormEvent) {
    event.preventDefault();
    if (!profile || saving) return;
    const value = name.trim();
    if (!value || value.length > 200) {
      setError("Enter a display name of up to 200 characters.");
      return;
    }
    const version = generation.current;
    setSaving(true);
    setError("");
    try {
      const updated = await accountRequest<Profile>("/me", "PATCH", {
        displayName: value,
      });
      if (version === generation.current) {
        setProfile(updated);
        setEditing(false);
      }
    } catch (failure) {
      if (version === generation.current) setError(problem(failure));
    } finally {
      if (version === generation.current) setSaving(false);
    }
  }

  return (
    <div
      className="app-shell"
      data-mode={mode === "chat" ? "chats" : "guest"}
      data-theme={theme === "auto" ? undefined : theme}
    >
      <header className="topbar">
        <a className="brand" href="/" aria-label="Messaging App home">
          Murmur
        </a>
        <nav aria-label="Messaging modes" className="mode-nav">
          <button
            type="button"
            aria-current={mode === "chat" ? "page" : undefined}
            onClick={() => setMode("chat")}
          >
            Chats
          </button>
          <button
            type="button"
            aria-current={mode === "rooms" ? "page" : undefined}
            onClick={() => setMode("rooms")}
          >
            Guest rooms
          </button>
        </nav>
        <label className="theme-picker">
          Theme{" "}
          <select
            value={theme}
            onChange={(event) => {
              const value = event.target.value as "auto" | "light" | "dark";
              setTheme(value);
              if (value === "auto") localStorage.removeItem("murmur-theme");
              else localStorage.setItem("murmur-theme", value);
            }}
          >
            <option value="auto">System</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </label>
        {profile && (
          <div className="account">
            <span className="account-name">
              {profile.displayName ?? profile.email}
            </span>
            <button
              type="button"
              className="quiet"
              onClick={() => {
                setName(profile.displayName ?? "");
                setError("");
                setEditing(true);
              }}
            >
              Account
            </button>
            {editing && (
              <Dialog
                onClose={() => {
                  if (!saving) {
                    setEditing(false);
                    setError("");
                  }
                }}
              >
                <form onSubmit={(event) => void saveName(event)}>
                  <h2>Change display name</h2>
                  <p>Current name: {profile.displayName ?? profile.email}</p>
                  <label>
                    Display name
                    <input
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      maxLength={200}
                      required
                      autoFocus
                    />
                  </label>
                  {error && (
                    <p role="alert" className="notice error">
                      {error}
                    </p>
                  )}
                  <div className="button-row">
                    <button type="submit" className="primary" disabled={saving}>
                      Save name
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => {
                        setEditing(false);
                        setError("");
                      }}
                    >
                      Cancel
                    </button>
                    <button type="button" onClick={() => void logout()}>
                      Sign out
                    </button>
                  </div>
                </form>
              </Dialog>
            )}
          </div>
        )}
      </header>
      <main className="content">
        {error && !editing && (
          <p role="alert" className="notice error">
            {error}
          </p>
        )}
        {mode === "chat" &&
          (profile ? (
            <Chats profile={profile} />
          ) : (
            <section className="signin entry" aria-labelledby="signin-title">
              <h1 id="signin-title">Chats</h1>
              <h2>Chats that stay.</h2>
              <p>
                Sign in to start a direct or group conversation and keep your
                message history.
              </p>
              {logoutState === "pending" ? (
                <p role="status">Signing out…</p>
              ) : logoutState === "failed" ? (
                <button
                  type="button"
                  className="primary"
                  onClick={() => void logout()}
                >
                  Retry sign out
                </button>
              ) : loading ? (
                <p role="status">Checking your session…</p>
              ) : (
                <a className="primary" href="/auth/login">
                  Continue with Google
                </a>
              )}
              <button
                type="button"
                className="quiet"
                onClick={() => setMode("rooms")}
              >
                Try a guest room
              </button>
            </section>
          ))}
        <div hidden={mode !== "rooms"}>
          <Rooms />
        </div>
      </main>
    </div>
  );
}
