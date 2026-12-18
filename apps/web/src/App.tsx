import { AccountControls } from "./account/AccountControls";
import { SignInView } from "./account/SignInView";
import { useCallback, useEffect, useRef, useState } from "react";
import { problem } from "./api/client";
import { Chats } from "./chats/ChatsScreen";
import { Rooms } from "./rooms/RoomsScreen";
import {
  accountRequest,
  currentProfile,
  logoutPending,
  sessionChanges,
  signOut,
  type Profile,
} from "./account/session";

type Theme = "auto" | "light" | "dark";

function initialTheme(): Theme {
  try {
    const saved = localStorage.getItem("murmur-theme");
    return saved === "light" || saved === "dark" ? saved : "auto";
  } catch {
    return "auto";
  }
}

export function App() {
  const [mode, setMode] = useState<"chat" | "rooms">(() =>
    new URLSearchParams(location.search).has("room") ? "rooms" : "chat",
  );
  const [theme, setTheme] = useState(initialTheme);
  const [profile, setProfile] = useState<Profile>();
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [logoutState, setLogoutState] = useState<"idle" | "pending" | "failed">(
    () => (logoutPending() ? "failed" : "idle"),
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
        () => {
          if (active && generation.current === initialGeneration)
            setError("Sign-in didn’t finish. Try again.");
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
              const value = event.target.value as Theme;
              setTheme(value);
              try {
                if (value === "auto") localStorage.removeItem("murmur-theme");
                else localStorage.setItem("murmur-theme", value);
              } catch {
                // The theme can still change for this page without storage.
              }
            }}
          >
            <option value="auto">System</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </label>
        {profile && (
          <AccountControls
            profile={profile}
            editing={editing}
            setEditing={setEditing}
            name={name}
            setName={setName}
            saving={saving}
            error={error}
            setError={setError}
            saveName={saveName}
            logout={logout}
          />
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
            <SignInView
              logoutState={logoutState}
              loading={loading}
              logout={logout}
              openRooms={() => setMode("rooms")}
            />
          ))}
        <div hidden={mode !== "rooms"}>
          <Rooms />
        </div>
      </main>
    </div>
  );
}
