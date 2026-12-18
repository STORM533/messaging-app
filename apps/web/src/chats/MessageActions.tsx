import { useEffect, useId, useState } from "react";
import { Dialog } from "../ui/Dialog";
import type { ChatMessage } from "./models";

export function MessageActions({
  message,
  blocked,
  connected,
  revise,
}: {
  message: ChatMessage;
  blocked: boolean;
  connected: boolean;
  revise: (message: ChatMessage, body?: string) => Promise<void>;
}) {
  const [action, setAction] = useState<"edit" | "delete" | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const heading = useId();
  const deadline = Date.parse(message.createdAt) + 15 * 60_000;
  const [expired, setExpired] = useState(() => Date.now() >= deadline);
  useEffect(() => {
    if (expired) return;
    const timer = setTimeout(
      () => setExpired(true),
      Math.max(0, deadline - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [deadline, expired]);

  const [reviewed, setReviewed] = useState(message.revision);
  const changed = reviewed !== message.revision;
  const editing = action === "edit";
  const bytes = new TextEncoder().encode(draft).length;
  const canEdit = !expired && !blocked;
  const invalid =
    editing &&
    (!canEdit || !draft.trim() || draft === message.body || bytes > 2000);

  function close() {
    if (busy) return;
    setAction(null);
    setDraft("");
    setError("");
  }

  async function submit() {
    if (busy || changed || invalid || !connected) return;
    setBusy(true);
    setError("");
    try {
      await revise(message, editing ? draft : undefined);
      setAction(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="message-actions">
      {canEdit && (
        <button
          type="button"
          disabled={!connected}
          onClick={() => {
            setReviewed(message.revision);
            setDraft(message.body);
            setAction("edit");
          }}
        >
          Edit
        </button>
      )}
      <button
        type="button"
        disabled={!connected}
        onClick={() => {
          setReviewed(message.revision);
          setAction("delete");
        }}
      >
        Delete
      </button>
      {action && (
        <Dialog labelledBy={heading} onClose={close}>
          <h2 id={heading}>{editing ? "Edit message" : "Delete message?"}</h2>
          {editing ? (
            <>
              <label>
                Message text
                <textarea
                  rows={4}
                  value={draft}
                  readOnly={busy}
                  onChange={(event) => setDraft(event.target.value)}
                />
              </label>
              <span className={bytes > 2000 ? "field-error" : "subtle"}>
                {bytes} / 2000 bytes
              </span>
              {!canEdit && (
                <p role="alert">
                  {expired
                    ? "The 15-minute editing window has closed."
                    : "Editing is unavailable while blocked."}
                </p>
              )}
            </>
          ) : (
            <p>
              This replaces your message for everyone in this chat. You can’t
              undo it.
            </p>
          )}
          {changed && (
            <div role="alert">
              <p>Latest message: {message.body}</p>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setReviewed(message.revision);
                  setError("");
                }}
              >
                I reviewed the latest version
              </button>
            </div>
          )}
          {error && (
            <p role="alert" className="field-error">
              {error}
            </p>
          )}
          <div className="message-actions">
            <button type="button" onClick={close} disabled={busy}>
              Cancel
            </button>
            <button
              type="button"
              className={editing ? "primary" : "danger"}
              disabled={busy || changed || invalid || !connected}
              onClick={() => void submit()}
            >
              {editing ? "Save changes" : "Confirm delete"}
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
