import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Socket } from "socket.io-client";
import { ApiError, problem } from "../api/client";
import { accountRequest, type Profile } from "../account/session";
import { call, mergeMessages, type Draft } from "../messaging/messages";
import { Composer } from "../messaging/Composer";
import { Timeline } from "../messaging/Timeline";
import { useRemoteTyping } from "../messaging/realtime";
import {
  participantNames,
  title,
  type Chat,
  type ChatMessage,
  type History,
  type Receipt,
} from "./models";
import { ModerationDialogs } from "./ModerationDialogs";
type ConnectionFailure = Error & { data?: { retryAfter?: number } };

export function Conversation({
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
      setNotice(
        "Reconnecting… your draft is safe. We’ll catch up when you’re back.",
      );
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
          People
        </button>
      </header>
      <ModerationDialogs
        showPeople={showPeople}
        setShowPeople={setShowPeople}
        chat={chat}
        profile={profile}
        displayName={displayName}
        online={online}
        confirmBlock={confirmBlock}
        setConfirmBlock={setConfirmBlock}
        reporting={reporting}
        setReporting={setReporting}
        reportMessage={reportMessage}
        setReportMessage={setReportMessage}
        reason={reason}
        setReason={setReason}
        moderating={moderating}
        error={error}
        changeBlock={changeBlock}
        submitReport={submitReport}
        messages={messages}
        refresh={refresh}
      />
      {moderationStatus && (
        <p role="status" className="notice">
          {moderationStatus}
        </p>
      )}
      {chat.blocked && (
        <p role="status" className="notice">
          {chat.blockedByMe
            ? "You blocked this participant. Unblock to send messages."
            : "Sending is unavailable in this chat."}
        </p>
      )}
      {notice && !chat.blocked && (
        <p role="status" className="notice problem">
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
      {error && !showPeople && !reporting && (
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
