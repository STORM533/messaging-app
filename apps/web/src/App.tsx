import { useEffect, useState } from "react";
import { problem } from "./api";
import { Chats } from "./chats";
import { Rooms } from "./rooms";
import {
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
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const unsubscribe = sessionChanges(() => setProfile(undefined));
    void currentProfile()
      .then(
        (value) => {
          if (active) setProfile(value);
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
    try {
      await signOut();
      setProfile(undefined);
    } catch (failure) {
      setError(problem(failure));
    }
  }

  async function copyId() {
    if (!profile) return;
    try {
      await navigator.clipboard.writeText(profile.id);
      setNotice("Your user ID was copied.");
    } catch {
      setNotice(`Your user ID is ${profile.id}.`);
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
            <button
              type="button"
              className="quiet"
              onClick={() => {
                void copyId();
              }}
            >
              Copy user ID
            </button>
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
        {notice && (
          <p role="status" className="notice">
            {notice}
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
