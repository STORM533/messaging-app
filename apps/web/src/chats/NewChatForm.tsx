import { useState, type FormEvent } from "react";
import { problem } from "../api/client";
import { accountRequest } from "../account/session";
import type { Chat } from "./models";

export function NewChat({ created }: { created: (chat: Chat) => void }) {
  const [group, setGroup] = useState(false);
  const [name, setName] = useState("");
  const [members, setMembers] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (working) return;
    const names = group
      ? members
          .split("\n")
          .map((value) => value.trim())
          .filter(Boolean)
      : [members.trim()];
    if (group && !name.trim()) {
      setError("Enter a group name.");
      return;
    }
    if (group && !names.length) {
      setError("Add at least one participant display name.");
      return;
    }
    if (
      names.some((value) => !value || value.length > 200) ||
      !names.length ||
      names.length > 49
    ) {
      setError("Enter up to 49 display names, each at most 200 characters.");
      return;
    }
    setWorking(true);
    setError("");
    try {
      const chat = await accountRequest<Chat>(
        "/chats",
        "POST",
        group
          ? { type: "group", name: name.trim(), participantNames: names }
          : { type: "direct", participantName: names[0] },
      );
      created({ ...chat, unreadCount: 0 });
    } catch (error) {
      setError(problem(error));
    } finally {
      setWorking(false);
    }
  }

  return (
    <form
      className="new-chat"
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <label className="check">
        <input
          type="checkbox"
          checked={group}
          onChange={(event) => setGroup(event.target.checked)}
        />{" "}
        Group chat
      </label>
      {group && (
        <label>
          Group name
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={120}
            required
          />
        </label>
      )}
      <label>
        {group
          ? "Participant display names, one per line"
          : "Recipient display name"}
        {group ? (
          <textarea
            value={members}
            onChange={(event) => setMembers(event.target.value)}
            required
          />
        ) : (
          <input
            value={members}
            onChange={(event) => setMembers(event.target.value)}
            required
            maxLength={200}
            autoComplete="off"
          />
        )}
      </label>
      {error && (
        <p role="alert" className="field-error">
          {error}
        </p>
      )}
      <button type="submit" className="primary" disabled={working}>
        Create chat
      </button>
    </form>
  );
}
