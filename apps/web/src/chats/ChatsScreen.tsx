import { useCallback, useEffect, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { ApiError, problem } from "../api/client";
import { accessToken, accountRequest, type Profile } from "../account/session";
import { ConversationList } from "./ConversationList";
import { Conversation } from "./Conversation";
import { type Chat, type ChatMessage } from "./models";

type ConnectionFailure = Error & { data?: { retryAfter?: number } };

export function Chats({ profile }: { profile: Profile }) {
  const [chats, setChats] = useState<Chat[]>();
  const [gateway, setGateway] = useState<Socket>();
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [newChat, setNewChat] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const drawerButton = useRef<HTMLButtonElement>(null);
  const drawerHeading = useRef<HTMLHeadingElement>(null);
  const drawerSidebar = useRef<HTMLDialogElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refreshVersion = useRef(0);
  const selectedChat = useRef(selected);
  selectedChat.current = selected;

  useEffect(() => {
    const mobile = window.matchMedia("(max-width: 760px)");
    const sidebar = drawerSidebar.current;
    if (!sidebar) return;
    function sync() {
      if (!sidebar) return;
      if (sidebar.open) sidebar.close();
      if (mobile.matches && drawer) {
        sidebar.showModal();
        drawerHeading.current?.focus();
      } else if (!mobile.matches) sidebar.show();
    }
    sync();
    mobile.addEventListener("change", sync);
    return () => mobile.removeEventListener("change", sync);
  }, [drawer]);

  function closeDrawer() {
    setDrawer(false);
    if (window.matchMedia("(max-width: 760px)").matches) {
      drawerButton.current?.focus();
    }
  }

  const refresh = useCallback(() => {
    if (timer.current !== undefined) return;
    const version = ++refreshVersion.current;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      void accountRequest<{ chats: Chat[] }>("/chats").then(
        ({ chats: latest }) => {
          if (version !== refreshVersion.current) return;
          setChats(latest);
          setError("");
        },
        (error: unknown) => {
          if (version === refreshVersion.current) setError(problem(error));
        },
      );
    }, 150);
  }, []);

  useEffect(() => {
    let pendingRetry: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let failures = 0;
    let refreshFailed = false;
    const connection = io("/chat", {
      transports: ["websocket"],
      autoConnect: false,
      auth: (callback: (data: { token: string }) => void) => {
        refreshFailed = false;
        void accessToken().then(
          (token) => {
            if (!stopped) callback({ token: token ?? "" });
          },
          (error: unknown) => {
            if (stopped) return;
            refreshFailed = true;
            // No empty handshake on network failure. Restart the namespace
            // explicitly since Socket.IO is waiting for its auth callback.
            connection.disconnect();
            retry(error instanceof ApiError ? error.retryAfter : undefined);
          },
        );
      },
    });

    function retry(retryAfter?: number) {
      clearTimeout(pendingRetry);
      const delay = Math.max(retryAfter ?? 0, Math.min(30, 2 ** failures++));
      pendingRetry = setTimeout(() => {
        if (!stopped) connection.connect();
      }, delay * 1000);
    }
    connection.on("connect", () => {
      failures = 0;
      clearTimeout(pendingRetry);
      refresh();
    });
    connection.on("message:new", (message: ChatMessage) => {
      if (message.chatId !== selectedChat.current) refresh();
    });
    connection.on("message:updated", (message: ChatMessage) => {
      if (message.deletedAt) refresh();
    });
    connection.on("chat:availability", refresh);
    connection.on("disconnect", (reason) => {
      if (reason === "io server disconnect") connection.connect();
    });
    connection.on("connect_error", (failure: ConnectionFailure) => {
      if (
        stopped ||
        refreshFailed ||
        connection.active ||
        failure.message === "unauthorized"
      )
        return;
      retry(failure.data?.retryAfter);
    });
    setGateway(connection);
    refresh();
    connection.connect();
    return () => {
      stopped = true;
      refreshVersion.current++;
      clearTimeout(timer.current);
      timer.current = undefined;
      clearTimeout(pendingRetry);
      connection.removeAllListeners();
      connection.disconnect();
    };
  }, [profile.id, refresh]);

  const active = chats?.find((chat) => chat.id === selected);
  return (
    <section
      className="workspace"
      aria-label="Chats"
      onKeyDown={(event) => {
        if (!drawer) return;
        if (event.key === "Escape") {
          closeDrawer();
        } else if (event.key === "Tab") {
          const controls = Array.from(
            drawerSidebar.current?.querySelectorAll<HTMLElement>(
              'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
            ) ?? [],
          ).filter((element) => element.getClientRects().length > 0);
          const first = controls[0];
          const last = controls.at(-1);
          if (!first || !last) {
            event.preventDefault();
            drawerHeading.current?.focus();
          } else if (
            event.shiftKey &&
            (document.activeElement === first ||
              document.activeElement === drawerHeading.current)
          ) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }
      }}
    >
      <ConversationList
        drawer={drawer}
        drawerSidebar={drawerSidebar}
        drawerHeading={drawerHeading}
        closeDrawer={closeDrawer}
        newChat={newChat}
        toggleNewChat={() => setNewChat(!newChat)}
        error={error}
        refresh={refresh}
        chats={chats}
        selected={selected}
        profile={profile}
        select={(id) => {
          setSelected(id);
          closeDrawer();
        }}
        created={(chat) => {
          setChats((previous) => [
            chat,
            ...(previous ?? []).filter((item) => item.id !== chat.id),
          ]);
          setSelected(chat.id);
          setNewChat(false);
          closeDrawer();
          refresh();
        }}
      />
      <div className="conversation">
        <button
          type="button"
          ref={drawerButton}
          className="quiet mobile-drawer"
          aria-controls="conversation-list"
          aria-expanded={drawer}
          onClick={() => (drawer ? closeDrawer() : setDrawer(true))}
        >
          Conversations
        </button>
        {active && gateway ? (
          <Conversation
            key={active.id}
            chat={active}
            gateway={gateway}
            profile={profile}
            refresh={refresh}
            updateBlock={(state) => {
              refreshVersion.current++;
              clearTimeout(timer.current);
              timer.current = undefined;
              setChats((previous) =>
                previous?.map((item) =>
                  item.id === active.id ? { ...item, ...state } : item,
                ),
              );
              refresh();
            }}
          />
        ) : (
          <div className="empty-state">
            <h1>Chats</h1>
            <p>Choose a conversation or start a new one.</p>
          </div>
        )}
      </div>
    </section>
  );
}
