import { useEffect, useRef, useState } from "react";
import { problem } from "./api";
import { Chats } from "./chats";
import { Rooms } from "./rooms";
import {
  accountRequest,
  currentProfile,
  sessionChanges,
  signOut,
  type Profile,
} from "./session";

export function App() {
  const [mode, setMode] = useState<"chat" | "rooms">(() =>
    new URLSearchParams(location.search).has("room") ? "rooms" : "chat",
  );
  const [profile, setProfile] = useState<Profile>();
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const generation = useRef(0);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const initialGeneration = generation.current;
    const unsubscribe = sessionChanges(() => {
      generation.current++;
      setProfile(undefined);
      setEditing(false);
    });
    void currentProfile()
      .then(
        (value) => {
          if (active && generation.current === initialGeneration)
            setProfile(value);
        },
        (failure: unknown) => {
          if (active) setError(problem(failure));
        },
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  async function logout() {
    setError("");
    generation.current++;
    setEditing(false);
    try {
      await signOut();
      setProfile(undefined);
    } catch (failure) {
      setError(problem(failure));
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
      setSaving(false);
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Messaging App home">
          <span className="brand-icon" aria-hidden="true" />
          Messaging App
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
        {profile && (
          <div className="account">
            <span className="account-name">
              {profile.displayName ?? profile.email}
            </span>
            {editing ? (
              <form
                onSubmit={(event) => {
                  void saveName(event);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !saving) {
                    setEditing(false);
                    setError("");
                  }
                }}
              >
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
                <button type="submit" disabled={saving}>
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
              </form>
            ) : (
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  setName(profile.displayName ?? "");
                  setError("");
                  setEditing(true);
                }}
              >
                Change display name
              </button>
            )}
            <button
              type="button"
              className="quiet"
              onClick={() => {
                void logout();
              }}
            >
              Sign out
            </button>
          </div>
        )}
      </header>
      <main className="content">
        {error && (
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
              <p>
                Sign in to start a direct or group conversation and keep your
                message history.
              </p>
              {loading ? (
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
                Open a guest room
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
