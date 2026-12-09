import type { RefObject } from "react";
import type { Profile } from "../account/session";
import { NewChat } from "./NewChatForm";
import { title, type Chat } from "./models";

export function ConversationList({
  drawer,
  drawerSidebar,
  drawerHeading,
  closeDrawer,
  newChat,
  toggleNewChat,
  created,
  error,
  refresh,
  chats,
  selected,
  select,
  profile,
}: {
  drawer: boolean;
  drawerSidebar: RefObject<HTMLDialogElement | null>;
  drawerHeading: RefObject<HTMLHeadingElement | null>;
  closeDrawer: () => void;
  newChat: boolean;
  toggleNewChat: () => void;
  created: (chat: Chat) => void;
  error: string;
  refresh: () => void;
  chats: Chat[] | undefined;
  selected: string;
  select: (id: string) => void;
  profile: Profile;
}) {
  return (
    <dialog
      ref={drawerSidebar}
      aria-label="Conversations"
      onCancel={(event) => {
        event.preventDefault();
        closeDrawer();
      }}
      className={drawer ? "sidebar drawer-open" : "sidebar"}
      id="conversation-list"
    >
      <div className="sidebar-header">
        <h2 ref={drawerHeading} tabIndex={-1}>
          Conversations
        </h2>
        <button
          type="button"
          className="quiet drawer-close"
          onClick={closeDrawer}
          aria-label="Close conversations"
        >
          Close
        </button>
        <button
          type="button"
          className="quiet"
          onClick={toggleNewChat}
          aria-expanded={newChat}
        >
          New chat
        </button>
      </div>
      {newChat && <NewChat created={created} />}
      {error && (
        <p role="alert" className="notice error">
          {error}{" "}
          <button type="button" className="quiet" onClick={refresh}>
            Retry
          </button>
        </p>
      )}
      {!chats && !error && (
        <p className="subtle" role="status">
          Loading conversations…
        </p>
      )}
      {chats?.length === 0 && (
        <p className="subtle">No conversations yet. Start one with New chat.</p>
      )}
      <ul className="chat-list">
        {chats?.map((chat) => (
          <li key={chat.id}>
            <button
              type="button"
              className={
                selected === chat.id ? "chat-link selected" : "chat-link"
              }
              aria-current={selected === chat.id ? "true" : undefined}
              onClick={() => {
                select(chat.id);
              }}
            >
              <span>{title(chat, profile)}</span>
              {chat.unreadCount > 0 && (
                <span
                  className="unread"
                  aria-label={`${chat.unreadCount} unread`}
                >
                  {chat.unreadCount}
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>
    </dialog>
  );
}
