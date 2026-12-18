import { HostControls } from "./HostControls";
import { Dialog } from "../ui/Dialog";
import { problem } from "../api/client";
import { useEffect, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import {
  adjectives,
  animals,
  uniqueNamesGenerator,
} from "unique-names-generator";
import {
  call,
  SocketFailure,
  mergeMessages,
  type Draft,
} from "../messaging/messages";
import { Composer } from "../messaging/Composer";
import { Timeline } from "../messaging/Timeline";
import { useRemoteTyping } from "../messaging/realtime";
import type { State, Seat, RoomMessage } from "./RoomsScreen";

export function Room({
  seat,
  leave,
}: {
  seat: Seat;
  leave: (reason: string) => void;
}) {
  const [state, setState] = useState<State>(seat);
  const [messages, setMessages] = useState<RoomMessage[]>([]);
  const [retryJoin, setRetryJoin] = useState<(() => void) | null>(null);
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState("Connecting…");
  const [actionError, setActionError] = useState("");
  const [inviteNotice, setInviteNotice] = useState("");
  const [manualInvite, setManualInvite] = useState(false);
  const inviteAttempt = useRef(0);
  const inviteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const [clock, setClock] = useState(Date.now);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [showRoster, setShowRoster] = useState(false);
  const [timeNotice, setTimeNotice] = useState("");
  const defaultLifetime = 30 * 60 * 1000;
  const totalDuration =
    defaultLifetime + Math.max(0, state.expiresAt - seat.expiresAt);
  const previousRemaining = useRef(
    Math.max(0, Math.ceil((seat.expiresAt - Date.now()) / 1000)),
  );
  const { typing, showTyping } = useRemoteTyping();
  const connection = useRef<Socket>(null);
  const onClose = useRef(leave);
  onClose.current = leave;
  const { roomCode, guestId, guestToken } = seat;
  const host = state.hostGuestId === guestId;

  useEffect(
    () => () => {
      inviteAttempt.current++;
      clearTimeout(inviteTimer.current);
    },
    [],
  );

  useEffect(() => {
    const tick = () => setClock(Date.now());
    const timer = setInterval(tick, 1000);
    const deadline = setTimeout(
      tick,
      Math.max(0, state.expiresAt - Date.now()),
    );
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("pageshow", tick);
    return () => {
      clearInterval(timer);
      clearTimeout(deadline);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("pageshow", tick);
    };
  }, [state.expiresAt]);

  useEffect(() => {
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const socket = io("/room", {
      auth: { token: guestToken },
      transports: ["websocket"],
      autoConnect: false,
    });
    connection.current = socket;
    const close = (reason: string) => {
      active = false;
      onClose.current(reason);
    };
    let attempt = 0;
    function join(failures = 0) {
      if (!active || !socket.connected) return;
      clearTimeout(retry);
      setRetryJoin(null);
      const version = ++attempt;
      void call<{ state: State; messages: RoomMessage[] }>(
        socket,
        "room:join",
        { roomCode },
      ).then(
        (history) => {
          if (!active || version !== attempt) return;
          setState(history.state);
          setMessages((current) => mergeMessages(current, history.messages));
          setReady(true);
          setNotice("");
        },
        (error: unknown) => {
          if (!active || version !== attempt) return;
          if (
            error instanceof SocketFailure &&
            ["closed", "unauthorized", "forbidden"].includes(error.code)
          ) {
            close("unavailable");
            return;
          }
          if (failures >= 3) {
            setNotice("Room history is unavailable.");
            setRetryJoin(() => () => join());
            return;
          }
          const delay = Math.max(
            2 ** failures,
            error instanceof SocketFailure ? (error.retryAfter ?? 0) : 0,
          );
          setNotice("Room history is unavailable. Retrying…");
          retry = setTimeout(() => join(failures + 1), delay * 1000);
        },
      );
    }
    socket.on("connect", () => join());
    socket.on("disconnect", (reason) => {
      attempt++;
      clearTimeout(retry);
      setRetryJoin(null);
      if (active) {
        if (reason === "io server disconnect") {
          close("unavailable");
          return;
        }
        setReady(false);
        setNotice(
          "Reconnecting… your draft is safe. We’ll catch up when you’re back.",
        );
      }
    });
    socket.on(
      "connect_error",
      (error: Error & { data?: { retryAfter?: number } }) => {
        if (!active) return;
        if (error.message === "closed" || error.message === "unauthorized") {
          close("unavailable");
          return;
        }
        setNotice(
          error.data?.retryAfter
            ? `Retrying in ${error.data.retryAfter} seconds…`
            : "Reconnecting…",
        );
        if (!socket.active) {
          clearTimeout(retry);
          retry = setTimeout(
            () => {
              if (active) socket.connect();
            },
            (error.data?.retryAfter ?? 1) * 1000,
          );
        }
      },
    );
    socket.on("room:state", (next: State) => {
      if (active) setState(next);
    });
    socket.on("room:closed", ({ reason }: { reason: string }) => {
      if (active) close(reason);
    });
    socket.on("message:new", (message: RoomMessage) => {
      if (active) setMessages((current) => mergeMessages(current, [message]));
    });
    socket.on(
      "typing:update",
      (event: { guestId: string; state: "start" | "stop" }) => {
        if (active && event.guestId !== guestId)
          showTyping(event.guestId, event.state);
      },
    );
    socket.connect();
    return () => {
      active = false;
      clearTimeout(retry);
      socket.disconnect();
      connection.current = null;
    };
  }, [guestId, guestToken, roomCode, showTyping]);

  const remaining = Math.max(0, Math.ceil((state.expiresAt - clock) / 1000));
  const expiry = `${String(Math.floor(remaining / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`;
  const active = ready && remaining > 0;
  useEffect(() => {
    if (remaining > 0) return;
    setMessages([]);
    setReady(false);
    // A disconnected guest can miss an extension. Allow a fresh join during
    // the seat grace period, but never display the expired snapshot or draft.
    if (connection.current?.connected) {
      onClose.current("expired");
      return;
    }
    const timer = setTimeout(() => onClose.current("expired"), 30_000);
    return () => clearTimeout(timer);
  }, [remaining]);
  const legacyGuests = [
    ...new Set(
      [
        ...state.members,
        ...messages
          .filter((message) => !message.guestNumber)
          .map((message) => message.guestId),
      ].filter((id) => !state.guestNumbers?.[id]),
    ),
  ].sort();

  useEffect(() => {
    const previous = previousRemaining.current;
    if (previous > 300 && remaining <= 300)
      setTimeNotice("5 minutes remaining.");
    else if (previous > 60 && remaining <= 60)
      setTimeNotice("1 minute remaining.");
    previousRemaining.current = remaining;
  }, [remaining]);

  if (remaining === 0)
    return (
      <section className="entry">
        <p role="status">This room has expired.</p>
        <button type="button" onClick={() => onClose.current("expired")}>
          Leave room
        </button>
      </section>
    );

  function label(id: string, number = state.guestNumbers?.[id]) {
    if (id === guestId) return "You";
    if (id === state.hostGuestId) return "Host";
    const name = uniqueNamesGenerator({
      dictionaries: [adjectives, animals],
      separator: " ",
      style: "capital",
      seed: id,
    });
    return number === undefined
      ? `${name} · earlier guest ${legacyGuests.indexOf(id) + 1}`
      : `${name} ${number}`;
  }

  async function send(draft: Draft) {
    const socket = connection.current;
    if (!socket || !active) throw new Error("Wait for the room to reconnect.");
    await call(socket, "message:send", { roomCode, ...draft });
  }

  async function operate(event: string, extra: object = {}) {
    const socket = connection.current;
    if (!socket || !active) {
      if (event === "room:leave") onClose.current("left");
      return;
    }
    setActionError("");
    try {
      const response = await call<{ state?: State; reason?: string }>(
        socket,
        event,
        { roomCode, ...extra },
      );
      if (response.state) setState(response.state);
      if (event === "room:leave") onClose.current("left");
      if (event === "room:end") onClose.current("ended");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : problem(error));
    }
  }

  const inviteUrl = new URL(
    `/?room=${encodeURIComponent(roomCode)}`,
    location.origin,
  ).href;

  async function share() {
    const attempt = ++inviteAttempt.current;
    clearTimeout(inviteTimer.current);
    setInviteNotice("");
    try {
      await navigator.clipboard.writeText(inviteUrl);
      if (attempt !== inviteAttempt.current) return;
      setManualInvite(false);
      setInviteNotice("Invite link copied.");
      inviteTimer.current = setTimeout(() => setInviteNotice(""), 5000);
    } catch {
      if (attempt !== inviteAttempt.current) return;
      setManualInvite(true);
    }
  }

  return (
    <section className="workspace room-workspace" aria-label="Guest room">
      {showRoster && (
        <Dialog
          labelledBy="room-roster-heading"
          onClose={() => setShowRoster(false)}
        >
          <h2 id="room-roster-heading">Room participants</h2>
          <ul className="participants">
            {state.members.map((id) => (
              <li key={id}>
                {label(id)}
                {id === guestId && host && " · Host"}
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => setShowRoster(false)}>
            Close
          </button>
        </Dialog>
      )}
      {confirmEnd && (
        <Dialog
          labelledBy="end-room-heading"
          onClose={() => setConfirmEnd(false)}
        >
          <h2 id="end-room-heading">End room?</h2>
          <p>Everyone will leave and the room will close.</p>
          <div className="button-row">
            <button
              type="button"
              className="danger"
              onClick={() => {
                setConfirmEnd(false);
                void operate("room:end");
              }}
            >
              Confirm end room
            </button>
            <button type="button" onClick={() => setConfirmEnd(false)}>
              Cancel
            </button>
          </div>
        </Dialog>
      )}
      <div className="conversation">
        <header className="conversation-header">
          <div>
            <h1>Room {roomCode}</h1>
            <div className="room-countdown">
              <button type="button" onClick={() => setShowRoster(true)}>
                {state.members.length}/5 people
              </button>
              <span
                className="timer"
                role="timer"
                aria-label="Time remaining"
                aria-live="off"
              >
                {expiry}
              </span>
              <span>{state.locked ? "Locked" : "Unlocked"}</span>
            </div>
          </div>
          <div className="button-row">
            <button
              type="button"
              className="quiet"
              onClick={() => {
                void share();
              }}
            >
              Copy invite
            </button>
            <button
              type="button"
              className="quiet"
              onClick={() => {
                void operate("room:leave");
              }}
            >
              Leave room
            </button>
          </div>
        </header>
        <div className="timer-track" aria-hidden="true">
          <div
            className="timer-fill"
            style={{
              width: `${Math.min(100, Math.max(0, ((state.expiresAt - clock) / totalDuration) * 100))}%`,
            }}
          />
        </div>
        <HostControls
          host={host}
          active={active}
          locked={state.locked}
          guests={state.members
            .filter((id) => id !== guestId)
            .map((id) => ({ id, name: label(id) }))}
          operate={operate}
          confirmEnd={() => setConfirmEnd(true)}
        />
        {remaining <= 120 && (
          <p className="notice">Less than 2 minutes remaining.</p>
        )}
        <p role="status" className="sr-only">
          {timeNotice}
        </p>
        {inviteNotice && (
          <p role="status" className="notice">
            {inviteNotice}
          </p>
        )}
        {manualInvite && (
          <div className="room-invite-fallback">
            <label htmlFor="room-invite-link">Copy invite link manually</label>
            <input
              id="room-invite-link"
              value={inviteUrl}
              readOnly
              onFocus={(event) => event.currentTarget.select()}
            />
          </div>
        )}
        {notice && (
          <p role="status" className="notice problem">
            {notice}
            {retryJoin && (
              <button type="button" className="quiet" onClick={retryJoin}>
                Retry join
              </button>
            )}
          </p>
        )}
        {actionError && (
          <p role="alert" className="notice error">
            {actionError}
          </p>
        )}
        {!messages.length && <p className="empty-state">No messages yet.</p>}
        <Timeline
          messages={messages}
          own={(message) => message.guestId === guestId}
          author={(message) => label(message.guestId, message.guestNumber)}
        />
        {typing && (
          <p className="subtle" role="status">
            {label(typing)} is typing…
          </p>
        )}
        <Composer
          disabled={!active}
          send={send}
          onTyping={(status) =>
            connection.current?.volatile.emit("typing:" + status, { roomCode })
          }
        />
      </div>
    </section>
  );
}
