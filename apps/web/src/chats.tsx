import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { io, type Socket } from "socket.io-client";
import { ApiError, problem } from "./api";
import {
  call,
  Composer,
  mergeMessages,
  Timeline,
  useRemoteTyping,
  type Draft,
  type Message,
} from "./messaging";
import { accessToken, accountRequest, type Profile } from "./session";

interface Chat {
  id: string;
  type: "direct" | "group";
  name: string | null;
  members: string[];
  memberProfiles?: Array<{ id: string; displayName: string | null }>;
  createdBy: string;
  unreadCount: number;
  blocked?: boolean;
  blockedByMe?: boolean;
}
interface ChatMessage extends Message {
  chatId: string;
  senderId: string;
}
interface Receipt {
  chatId: string;
  userId: string;
  lastDeliveredId: string | null;
  lastReadId: string | null;
  updatedAt: string;
}
interface History {
  messages: ChatMessage[];
  nextCursor: string | null;
  receipts: Receipt[];
}

function participantNames(chat: Chat, profile: Profile) {
  const profiles = new Map(
    chat.memberProfiles?.map((member) => [
      member.id,
      member.displayName?.trim(),
    ]),
  );
  profiles.set(profile.id, profile.displayName?.trim());
  const counts = new Map<string, number>();
  for (const id of chat.members) {
    const name = profiles.get(id);
    if (name) {
      const key = name.toLocaleLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const labels = new Map(
    chat.members.map((id, index) => {
      const name = profiles.get(id);
      const position = index + 1;
      return [
        id,
        id === profile.id
          ? "You"
          : !name
            ? `Participant ${position}`
            : (counts.get(name.toLocaleLowerCase()) ?? 0) > 1
              ? `${name} (participant ${position})`
              : name,
      ];
    }),
  );
  return (id: string) => labels.get(id) ?? "Former participant";
}

function title(chat: Chat, profile: Profile) {
  const other = chat.members.find((member) => member !== profile.id);
  return (
    chat.name ??
    `Chat with ${other ? participantNames(chat, profile)(other) : "you"}`
  );
}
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
  const drawerSidebar = useRef<HTMLElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refreshVersion = useRef(0);
  const selectedChat = useRef(selected);
  selectedChat.current = selected;

  useEffect(() => {
    const mobile = window.matchMedia("(max-width: 760px)");
    if (drawer && mobile.matches) {
      drawerHeading.current?.focus();
    }
    function handleViewportChange(event: MediaQueryListEvent) {
      if (drawer && !event.matches) {
        setDrawer(false);
        drawerHeading.current?.focus();
      }
    }
    mobile.addEventListener("change", handleViewportChange);
    return () => mobile.removeEventListener("change", handleViewportChange);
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
    const connection = io("/chat", {
      transports: ["websocket"],
      autoConnect: false,
      auth: (callback: (data: { token: string }) => void) => {
        void accessToken().then(
          (token) => callback({ token: token ?? "" }),
          () => callback({ token: "" }),
        );
      },
    });

    connection.on("connect", () => {
      clearTimeout(pendingRetry);
      refresh();
    });
    connection.on("message:new", (message: ChatMessage) => {
      if (message.chatId !== selectedChat.current) refresh();
    });
    connection.on("disconnect", (reason) => {
      if (reason === "io server disconnect") connection.connect();
    });
    connection.on("connect_error", (failure: ConnectionFailure) => {
      if (connection.active || failure.message === "unauthorized") return;
      clearTimeout(pendingRetry);
      pendingRetry = setTimeout(
        () => connection.connect(),
        (failure.data?.retryAfter ?? 1) * 1000,
      );
    });
    setGateway(connection);
    refresh();
    connection.connect();
    return () => {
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
      {drawer && (
        <button
          type="button"
          className="drawer-backdrop"
          aria-hidden="true"
          onClick={closeDrawer}
          tabIndex={-1}
        />
      )}
      <aside
        ref={drawerSidebar}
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
            onClick={() => setNewChat(!newChat)}
            aria-expanded={newChat}
          >
            New chat
          </button>
        </div>
        {newChat && (
          <NewChat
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
        )}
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
        {chats?.length === 0 && <p className="subtle">No conversations yet.</p>}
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
                  setSelected(chat.id);
                  closeDrawer();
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
      </aside>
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

function NewChat({ created }: { created: (chat: Chat) => void }) {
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
      <button type="submit" className="primary" disabled={working}>
        Create chat
      </button>
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
    </form>
  );
}

function Conversation({
  chat,
  gateway,
  profile,
  refresh,
  updateBlock,
}: {
  chat: Chat;
  gateway: Socket;
  profile: Profile;
  refresh: () => void;
  updateBlock: (state: { blocked: boolean; blockedByMe: boolean }) => void;
}) {
  const anchor = useRef<ChatMessage | undefined>(undefined);
  const observed = useRef<ChatMessage[]>([]);
  const synchronize = useRef<(() => Promise<void>) | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [receipts, setReceipts] = useState<Record<string, Receipt>>({});
  const [older, setOlder] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [notice, setNotice] = useState("Connecting…");
  const [error, setError] = useState("");
  const [online, setOnline] = useState<Record<string, boolean>>({});
  const { typing, showTyping } = useRemoteTyping();
  const [showPeople, setShowPeople] = useState(false);
  const [confirmBlock, setConfirmBlock] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [reportMessage, setReportMessage] = useState("");
  const [reason, setReason] = useState("");
  const [moderating, setModerating] = useState(false);
  const [moderationStatus, setModerationStatus] = useState("");
  const { id: chatId } = chat;
  const displayName = participantNames(chat, profile);

  function absorb(incoming: ChatMessage[], bootstrap = false) {
    observed.current = mergeMessages(observed.current, incoming);
    if (bootstrap && incoming.length) {
      const newest = incoming.reduce((left, right) =>
        left.sequence > right.sequence ? left : right,
      );
      if (!anchor.current || newest.sequence > anchor.current.sequence)
        anchor.current = newest;
    }
    // Keep the last contiguous server cursor even when live events arrive out of order.
    for (const message of observed.current) {
      if (message.sequence === (anchor.current?.sequence ?? 0) + 1)
        anchor.current = message;
    }
    setMessages(observed.current);
  }

  function updateReceipt(receipt: Receipt) {
    setReceipts((previous) => {
      const current = previous[receipt.userId];
      return current && current.updatedAt > receipt.updatedAt
        ? previous
        : { ...previous, [receipt.userId]: receipt };
    });
  }

  useEffect(() => {
    let active = true;
    let syncing: Promise<void> | undefined;
    let lastDelivered = "";
    let lastRead = "";

    function mark() {
      const latest = anchor.current;
      if (!latest || !gateway.connected || !active) return;
      const visible = document.visibilityState === "visible";
      if (visible ? lastRead === latest.id : lastDelivered === latest.id)
        return;
      if (visible) lastRead = latest.id;
      lastDelivered = latest.id;
      const operation = visible ? "message:read" : "message:delivered";
      const payload = visible
        ? { chatId, lastReadId: latest.id }
        : { chatId, lastDeliveredId: latest.id };
      void call(gateway, operation, payload).then(
        () => {
          if (active && visible) refresh();
        },
        () => {
          refresh();
          if (lastRead === latest.id) lastRead = "";
          if (lastDelivered === latest.id) lastDelivered = "";
        },
      );
    }

    async function runSync() {
      if (!active || !gateway.connected) return;
      try {
        let after = anchor.current?.id;
        if (!after) {
          const latest = await accountRequest<History>(
            `/chats/${chatId}/messages`,
          );
          if (!active) return;
          absorb(latest.messages, true);
          latest.receipts.forEach(updateReceipt);
          setOlder(latest.nextCursor);
        } else {
          // Follow the server cursor, keeping concurrent live messages in the same timeline.
          for (;;) {
            const page: History = await call<History>(
              gateway,
              "message:resume",
              { chatId, after },
            );
            if (!active) return;
            absorb(page.messages);
            page.receipts.forEach(updateReceipt);
            if (!page.nextCursor) break;
            after = page.nextCursor;
          }
        }
        if (active && gateway.connected) {
          setConnected(true);
          setNotice("");
          mark();
        }
      } catch (error) {
        if (active) refresh();
        if (active)
          setNotice(
            error instanceof ApiError
              ? problem(error)
              : error instanceof Error
                ? error.message
                : "Message history is temporarily unavailable.",
          );
      }
    }

    function sync() {
      return (syncing ??= runSync().finally(() => {
        syncing = undefined;
      }));
    }

    synchronize.current = sync;
    function onConnect() {
      setError("");
      lastDelivered = lastRead = "";
      void sync();
      void call<{
        members: Array<{ userId: string; state: "online" | "offline" }>;
      }>(gateway, "presence:get", { chatId })
        .then(({ members }) => {
          if (active)
            setOnline(
              Object.fromEntries(
                members.map(({ userId, state }) => [
                  userId,
                  state === "online",
                ]),
              ),
            );
        })
        .catch(() => {});
    }

    function onDisconnect() {
      if (!active) return;
      setConnected(false);
      setNotice("Reconnecting…");
    }

    function onConnectError(failure: ConnectionFailure) {
      if (!active) return;
      if (failure.message === "unauthorized") {
        setNotice("Your session expired. Sign in again to reconnect.");
        return;
      }
      setNotice(
        failure.data?.retryAfter
          ? `Retrying in ${failure.data.retryAfter} seconds…`
          : "Reconnecting…",
      );
    }

    function onMessage(message: ChatMessage) {
      if (!active || message.chatId !== chatId) return;
      absorb([message]);
      if (message.sequence > (anchor.current?.sequence ?? 0)) void sync();
      else mark();
    }

    function onReceipt(receipt: Receipt) {
      if (receipt.chatId === chatId) updateReceipt(receipt);
    }

    function onTyping(event: {
      chatId: string;
      userId: string;
      state: "start" | "stop";
    }) {
      if (event.chatId === chatId && event.userId !== profile.id)
        showTyping(event.userId, event.state);
    }

    function onPresence(presence: {
      chatId: string;
      userId: string;
      state: "online" | "offline";
    }) {
      if (presence.chatId === chatId)
        setOnline((previous) => ({
          ...previous,
          [presence.userId]: presence.state === "online",
        }));
    }

    gateway.on("connect", onConnect);
    gateway.on("disconnect", onDisconnect);
    gateway.on("connect_error", onConnectError);
    gateway.on("message:new", onMessage);
    gateway.on("receipt:update", onReceipt);
    gateway.on("typing:update", onTyping);
    gateway.on("presence:update", onPresence);
    document.addEventListener("visibilitychange", mark);
    if (gateway.connected) onConnect();
    return () => {
      active = false;
      gateway.off("connect", onConnect);
      gateway.off("disconnect", onDisconnect);
      gateway.off("connect_error", onConnectError);
      gateway.off("message:new", onMessage);
      gateway.off("receipt:update", onReceipt);
      gateway.off("typing:update", onTyping);
      gateway.off("presence:update", onPresence);
      document.removeEventListener("visibilitychange", mark);
      synchronize.current = null;
    };
  }, [chatId, gateway, profile.id, refresh, showTyping]);

  async function loadOlder() {
    if (!older) return;
    try {
      const history = await accountRequest<History>(
        `/chats/${chatId}/messages?before=${encodeURIComponent(older)}`,
      );
      absorb(history.messages);
      setOlder(history.nextCursor);
    } catch (error) {
      setError(problem(error));
      refresh();
    }
  }

  async function send(draft: Draft) {
    if (!gateway.connected || !connected)
      throw new Error("Wait for the chat to reconnect.");
    let serverId: string;
    try {
      ({ serverId } = await call<{ serverId: string }>(
        gateway,
        "message:send",
        { chatId, ...draft },
      ));
    } catch (error) {
      refresh();
      throw error;
    }
    if (!observed.current.some(({ id }) => id === serverId))
      await synchronize.current?.();
  }

  async function changeBlock() {
    if (moderating) return;
    setModerating(true);
    setError("");
    setModerationStatus("");
    try {
      const state = await accountRequest<{
        blocked: boolean;
        blockedByMe: boolean;
      }>(`/chats/${chatId}/block`, chat.blockedByMe ? "DELETE" : "POST");
      updateBlock(state);
      setConfirmBlock(false);
      setModerationStatus(
        state.blockedByMe
          ? "Blocked. Your message history is still available."
          : "Unblocked.",
      );
    } catch (error) {
      setError(problem(error));
      refresh();
    } finally {
      setModerating(false);
    }
  }

  async function submitReport(event: FormEvent) {
    event.preventDefault();
    if (moderating || !reason) return;
    setModerating(true);
    setError("");
    setModerationStatus("");
    try {
      await accountRequest(`/chats/${chatId}/reports`, "POST", {
        reason,
        ...(reportMessage ? { messageId: reportMessage } : {}),
      });
      setReporting(false);
      setReportMessage("");
      setReason("");
      setModerationStatus("Report submitted.");
    } catch (error) {
      setError(problem(error));
      refresh();
    } finally {
      setModerating(false);
    }
  }

  function receiptStatus(message: ChatMessage) {
    const position = (id: string | null) =>
      messages.find((item) => item.id === id)?.sequence ?? 0;
    const peers = chat.members.filter((id) => id !== profile.id);
    if (
      peers.length &&
      peers.every(
        (id) => position(receipts[id]?.lastReadId ?? null) >= message.sequence,
      )
    )
      return "Read";
    if (
      peers.length &&
      peers.every(
        (id) =>
          position(receipts[id]?.lastDeliveredId ?? null) >= message.sequence,
      )
    )
      return "Delivered";
    return "Sent";
  }

  return (
    <>
      <header className="conversation-header">
        <div>
          <h1>{title(chat, profile)}</h1>
          <p className="subtle">{chat.members.length} participants</p>
        </div>
        <button
          type="button"
          className="quiet"
          aria-expanded={showPeople}
          onClick={() => setShowPeople(!showPeople)}
        >
          Participants
        </button>
      </header>
      {showPeople && (
        <div className="people-panel">
          <ul className="participants">
            {chat.members.map((id) => (
              <li key={id}>
                <span>{displayName(id)}</span>
                <span className="subtle">
                  {online[id] ? "Online" : "Offline"}
                </span>
              </li>
            ))}
          </ul>
          <div className="group-controls">
            {chat.type === "direct" &&
              (chat.blockedByMe ? (
                <button
                  type="button"
                  onClick={() => void changeBlock()}
                  disabled={moderating}
                >
                  Unblock
                </button>
              ) : (
                !chat.blocked && (
                  <button type="button" onClick={() => setConfirmBlock(true)}>
                    Block
                  </button>
                )
              ))}
            <button
              type="button"
              onClick={() => {
                setReportMessage("");
                setReporting(true);
              }}
            >
              Report conversation
            </button>
            {confirmBlock && (
              <div>
                <p>
                  Block this participant? You can still view your message
                  history.
                </p>
                <button
                  type="button"
                  disabled={moderating}
                  onClick={() => void changeBlock()}
                >
                  Confirm block
                </button>{" "}
                <button
                  type="button"
                  disabled={moderating}
                  onClick={() => setConfirmBlock(false)}
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
          {chat.type === "group" && chat.createdBy === profile.id && (
            <GroupControls
              chat={chat}
              profile={profile}
              refresh={refresh}
              displayName={displayName}
            />
          )}
        </div>
      )}
      {reporting && (
        <form
          className="people-panel moderation-report"
          onSubmit={(event) => void submitReport(event)}
        >
          <h2>Report {reportMessage ? "message" : "conversation"}</h2>
          {reportMessage && (
            <p>
              Selected message:{" "}
              {messages.find((message) => message.id === reportMessage)?.body}
            </p>
          )}
          <label>
            Reason
            <select
              required
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            >
              <option value="">Choose a reason</option>
              <option value="spam">Spam</option>
              <option value="harassment">Harassment</option>
              <option value="threats">Threats</option>
              <option value="other">Other</option>
            </select>
          </label>
          <p>Submit this report for review?</p>
          <button type="submit" disabled={moderating || !reason}>
            Submit report
          </button>{" "}
          <button
            type="button"
            disabled={moderating}
            onClick={() => {
              setReporting(false);
              setReason("");
              setReportMessage("");
            }}
          >
            Cancel
          </button>
        </form>
      )}
      {moderationStatus && (
        <p role="status" className="notice">
          {moderationStatus}
        </p>
      )}
      {chat.blocked && (
        <p role="status" className="notice">
          {chat.blockedByMe
            ? "You blocked this participant. Unblock to send messages."
            : "This conversation is unavailable."}
        </p>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}{" "}
          {gateway.connected && (
            <button
              type="button"
              className="quiet"
              onClick={() => {
                void synchronize.current?.();
              }}
            >
              Retry
            </button>
          )}
        </p>
      )}
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
      {older && (
        <button
          type="button"
          className="quiet older"
          onClick={() => {
            void loadOlder();
          }}
        >
          Load earlier messages
        </button>
      )}
      {!messages.length && connected && (
        <p className="empty-state">No messages yet.</p>
      )}
      <Timeline
        messages={messages}
        own={(message) => message.senderId === profile.id}
        author={(message) => displayName(message.senderId)}
        status={receiptStatus}
        action={(message) =>
          message.senderId !== profile.id && (
            <button
              type="button"
              className="quiet"
              aria-label={`Report message from ${displayName(message.senderId)} at ${new Date(message.createdAt).toLocaleString()}`}
              onClick={() => {
                setReportMessage(message.id);
                setReason("");
                setReporting(true);
              }}
            >
              Report message
            </button>
          )
        }
      />
      {typing && !chat.blocked && (
        <p className="subtle" role="status">
          {displayName(typing)} is typing…
        </p>
      )}
      <Composer
        disabled={!connected || !!chat.blocked}
        send={send}
        onTyping={(state) =>
          !chat.blocked && gateway.volatile.emit("typing:" + state, { chatId })
        }
      />
    </>
  );
}

function GroupControls({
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
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
    </div>
  );
}
