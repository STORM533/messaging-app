import { useState } from "react";
import { problem } from "../api/client";
import { accountRequest, type Profile } from "../account/session";
import type { Chat } from "./models";

export function GroupControls({
  chat,
  profile,
  refresh,
  displayName,
}: {
  chat: Chat;
  profile: Profile;
  refresh: () => void;
  displayName: (id: string) => string;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");

  async function change(method: string, id: string) {
    setError("");
    try {
      await accountRequest(
        method === "POST"
          ? `/chats/${chat.id}/members`
          : `/chats/${chat.id}/members/${encodeURIComponent(id)}`,
        method,
        method === "POST" ? { displayName: id.trim() } : undefined,
      );
      setName("");
      refresh();
    } catch (error) {
      setError(problem(error));
    }
  }

  return (
    <div className="group-controls">
      {error && (
        <p role="alert" className="notice error field-error">
          {error}
        </p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void change("POST", name);
        }}
      >
        <label>
          Add a member by display name
          <input
            value={name}
            maxLength={200}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <button type="submit" disabled={!name.trim()}>
          Add member
        </button>
      </form>
      {chat.members
        .filter((id) => id !== profile.id)
        .map((id) => (
          <button
            key={id}
            type="button"
            className="quiet"
            onClick={() => {
              void change("DELETE", id);
            }}
          >
            Remove {displayName(id)}
          </button>
        ))}
    </div>
  );
}
