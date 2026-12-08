import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type { Socket } from "socket.io-client";
import { describeFailure } from "./api";

export interface Message {
  id: string;
  createdAt: string;
  sequence: number;
  clientMsgId: string;
  body: string;
}

export interface Draft {
  clientMsgId: string;
  body: string;
}

export type Result<Value extends object = Record<never, never>> =
  (Value & { ok: true }) | { ok: false; code: string; retryAfter?: number };

export async function call<Value extends object>(
  socket: Socket,
  event: string,
  payload: object,
) {
  const result = (await socket
    .timeout(4000)
    .emitWithAck(event, payload)) as Result<Value>;
  if (!result.ok) throw new Error(describeFailure(result));
  return result;
}

export function mergeMessages<Item extends Message>(
  previous: Item[],
  incoming: Item[],
) {
  const byId = new Map(previous.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort(
    (left, right) => left.sequence - right.sequence,
  );
}

export function Timeline<Item extends Message>({
  messages,
  own,
  author,
  status,
  action,
}: {
  messages: Item[];
  own: (message: Item) => boolean;
  author: (message: Item) => string;
  status?: (message: Item) => string;
  action?: (message: Item) => React.ReactNode;
}) {
  const tail = useRef<HTMLLIElement>(null);
  const lastId = messages.at(-1)?.id;
  useEffect(() => {
    tail.current?.scrollIntoView?.({ block: "nearest" });
  }, [lastId]);

  return (
    <ol className="timeline" aria-label="Messages" role="log">
      {messages.map((message) => (
        <li
          key={message.id}
          className={own(message) ? "message is-own" : "message"}
        >
          <div className="message-meta">
            <strong>{author(message)}</strong>
            <time dateTime={message.createdAt}>
              {new Date(message.createdAt).toLocaleTimeString([], {
                hour: "numeric",
                minute: "2-digit",
              })}
            </time>
          </div>
          <p>{message.body}</p>
          {action?.(message)}
          {status && own(message) && (
            <span className="message-status">{status(message)}</span>
          )}
        </li>
      ))}
      <li ref={tail} aria-hidden="true" className="timeline-end" />
    </ol>
  );
}

export function useRemoteTyping() {
  const [typing, setTyping] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showTyping = useCallback((id: string, state: "start" | "stop") => {
    if (state === "stop") {
      setTyping((current) => (current === id ? "" : current));
      return;
    }
    clearTimeout(timer.current);
    setTyping(id);
    timer.current = setTimeout(() => setTyping(""), 2600);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { typing, showTyping };
}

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
      <textarea
        id={inputId}
        aria-describedby={infoId}
        placeholder="Write a message…"
        rows={2}
        value={body}
        onChange={(event) => change(event.target.value)}
        readOnly={sending || disabled}
      />
      <div className="composer-actions">
        <span id={infoId} className={bytes > 2000 ? "notice error" : "subtle"}>
          {bytes.toLocaleString()} / 2,000 bytes
        </span>
        <button type="submit" className="primary" disabled={!canSend}>
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
    </form>
  );
}
