import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type { Draft } from "./messages";

export function Composer({
  disabled,
  send,
  onTyping,
}: {
  disabled: boolean;
  send: (draft: Draft) => Promise<void>;
  onTyping: (state: "start" | "stop") => void;
}) {
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const failed = useRef<Draft | null>(null);
  const typing = useRef(false);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const notify = useRef(onTyping);
  notify.current = onTyping;
  const inputId = useId();
  const infoId = useId();
  const bytes = new TextEncoder().encode(body).length;
  const canSend = !disabled && !sending && body.trim() !== "" && bytes <= 2000;

  const stopTyping = useCallback(() => {
    clearTimeout(typingTimer.current);
    if (typing.current) notify.current("stop");
    typing.current = false;
  }, []);
  useEffect(() => stopTyping, [stopTyping]);
  useEffect(() => {
    if (disabled) stopTyping();
  }, [disabled, stopTyping]);

  function change(next: string) {
    setBody(next);
    if (disabled || !next.trim()) stopTyping();
    else {
      if (!typing.current) notify.current("start");
      typing.current = true;
      clearTimeout(typingTimer.current);
      typingTimer.current = setTimeout(stopTyping, 1600);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSend) return;
    const draft =
      failed.current?.body === body
        ? failed.current
        : { clientMsgId: crypto.randomUUID(), body };
    setSending(true);
    stopTyping();
    setError("");
    try {
      await send(draft);
      failed.current = null;
      setBody("");
    } catch (error) {
      failed.current = draft;
      setError(
        error instanceof Error && !/timeout/i.test(error.message)
          ? error.message
          : "No acknowledgement yet. Send again to retry.",
      );
    } finally {
      setSending(false);
    }
  }

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <label className="sr-only" htmlFor={inputId}>
        Message
      </label>
      <div className="composer-input-row">
        <textarea
          id={inputId}
          aria-describedby={infoId}
          placeholder="Write a message…"
          rows={1}
          value={body}
          onChange={(event) => change(event.target.value)}
          disabled={disabled}
          readOnly={sending}
        />
        <button type="submit" className="primary" disabled={!canSend}>
          {sending
            ? "Sending…"
            : failed.current?.body === body
              ? "Retry"
              : "Send"}
        </button>
      </div>
      <div className="composer-actions">
        <span id={infoId} className={bytes > 2000 ? "notice error" : "subtle"}>
          {bytes.toLocaleString()} / 2000 bytes
          {bytes > 2000 ? " — Message is too long." : ""}
        </span>
      </div>
      {error && (
        <p role="alert" className="notice error">
          Not sent. {error}
        </p>
      )}
    </form>
  );
}
