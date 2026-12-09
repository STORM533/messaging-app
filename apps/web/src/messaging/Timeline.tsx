import { useEffect, useRef } from "react";
import type { Message } from "./messages";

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

