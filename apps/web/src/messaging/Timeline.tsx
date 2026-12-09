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
    <ol
      className="timeline"
      aria-label="Messages"
      role="log"
      aria-relevant="additions"
    >
      {messages.map((message) => (
        <li
          key={message.id}
          className={own(message) ? "message is-own" : "message"}
        >
          <div className="message-bubble">
            <strong>{author(message)}</strong>
            <p>{message.body}</p>
            {action?.(message)}
          </div>
          <div className="message-meta">
            <time dateTime={message.createdAt}>
              {new Date(message.createdAt).toLocaleTimeString([], {
                hour: "numeric",
                minute: "2-digit",
              })}
            </time>
            {status && own(message) && (
              <span className="message-status">{status(message)}</span>
            )}
          </div>
        </li>
      ))}
      <li ref={tail} aria-hidden="true" className="timeline-end" />
    </ol>
  );
}
