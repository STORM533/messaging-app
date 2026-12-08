import { useEffect, useRef, useState, type FormEvent } from "react";
import { io, type Socket } from "socket.io-client";
import {
  adjectives,
  animals,
  uniqueNamesGenerator,
} from "unique-names-generator";
import { ApiError, problem, request } from "./api";
import {
  call,
  Composer,
  mergeMessages,
  Timeline,
  useRemoteTyping,
  type Draft,
  type Message,
} from "./messaging";

interface State {
  roomCode: string;
  hostGuestId: string;
  members: string[];
  guestNumbers?: Record<string, number>;
  expiresAt: number;
  locked: boolean;
}
interface Seat extends State {
  guestId: string;
  guestToken: string;
}
interface RoomMessage extends Message {
  guestId: string;
  guestNumber?: number;
}
const closeText: Record<string, string> = {
  ended: "The host ended this room.",
  removed: "The host removed you from this room.",
  empty: "You left the room.",
  left: "You left the room.",
  expired: "This room has expired or closed.",
};

export function Rooms() {
  const [roomCode, setRoomCode] = useState(
    () => new URLSearchParams(location.search).get("room")?.toUpperCase() ?? "",
  );
  const [room, setRoom] = useState<Seat>();
  const [notice, setNotice] = useState("");
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);

  async function enter(code?: string) {
    if (pending) return;
    setPending(true);
    setNotice("");
    try {
      const seat = await request<Seat>(
        code ? `/rooms/${encodeURIComponent(code)}/join` : "/rooms",
        "POST",
      );
      setRoom(seat);
    } catch (error) {
      setFailed(true);
      setNotice(
        error instanceof ApiError && error.status === 404
          ? "This room has expired or closed."
          : problem(error),
      );
    } finally {
      setPending(false);
    }
  }

  if (room)
    return (
      <Room
        seat={room}
        leave={(reason) => {
          setFailed(false);
          setNotice(closeText[reason] ?? closeText.expired!);
          setRoom(undefined);
        }}
      />
    );

  function join(event: FormEvent) {
    event.preventDefault();
    void enter(roomCode.trim());
  }

  return (
    <section className="entry" aria-labelledby="rooms-title">
      <div className="entry-intro">
        <h1 id="rooms-title">Guest rooms</h1>
        <p>
          Start a temporary conversation or join with a room code. Up to five
          people can join without an account.
        </p>
      </div>
      <div className="entry-options">
        <section className="entry-card">
          <h2>Create a room</h2>
          <p>
            Share the room code with your guests. Room history is deleted when
            the room closes.
          </p>
          <button
            type="button"
            className="primary"
            disabled={pending}
            onClick={() => {
              void enter();
            }}
          >
            Create room
          </button>
        </section>
        <section className="entry-card">
          <h2>Join a room</h2>
          <form onSubmit={join} className="join-form">
            <label htmlFor="room-code">Room code</label>
            <input
              id="room-code"
              value={roomCode}
              onChange={(event) =>
                setRoomCode(event.target.value.toUpperCase())
              }
              autoComplete="off"
              spellCheck={false}
              maxLength={8}
              pattern="[A-Z2-7]{8}"
              required
              placeholder="8-character code"
            />
            <button
              type="submit"
              className="primary"
              disabled={pending || !/^[A-Z2-7]{8}$/.test(roomCode)}
            >
              Join room
            </button>
          </form>
        </section>
      </div>
      {notice && (
        <p
          role={failed ? "alert" : "status"}
          className={failed ? "notice error" : "notice"}
        >
          {notice}
        </p>
      )}
    </section>
  );
}

function Room({
  seat,
  leave,
}: {
  seat: Seat;
  leave: (reason: string) => void;
}) {
  const [state, setState] = useState<State>(seat);
  const [messages, setMessages] = useState<RoomMessage[]>([]);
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
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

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
    socket.on("connect", () => {
      void call<{ state: State; messages: RoomMessage[] }>(
        socket,
        "room:join",
        { roomCode },
      ).then(
        (history) => {
          if (!active) return;
          setState(history.state);
          setMessages((current) => mergeMessages(current, history.messages));
          setReady(true);
          setNotice("");
        },
        () => {
          if (active) setNotice("Room history is unavailable. Reconnecting…");
        },
      );
    });
    socket.on("disconnect", (reason) => {
      if (active) {
        if (reason === "io server disconnect") {
          close("expired");
          return;
        }
        setReady(false);
        setNotice("Reconnecting…");
      }
    });
    socket.on(
      "connect_error",
      (error: Error & { data?: { retryAfter?: number } }) => {
        if (!active) return;
        if (error.message === "closed" || error.message === "unauthorized") {
          close("expired");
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
  const expiry = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
  const active = ready && remaining > 0;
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
      <aside className="sidebar">
        <h2>
          Participants <span className="subtle">{state.members.length}/5</span>
        </h2>
        <ul className="participants">
          {state.members.map((id) => (
            <li key={id}>
              <span>
                {label(id)}
                {id === guestId && host ? " · Host" : ""}
              </span>
              {host && id !== guestId && (
                <button
                  type="button"
                  className="quiet"
                  disabled={!active}
                  aria-label={`Remove ${label(id)}`}
                  onClick={() => {
                    void operate("room:remove", { guestId: id });
                  }}
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
        {host && (
          <div className="room-controls">
            <button
              type="button"
              disabled={!active}
              onClick={() => {
                void operate("room:lock", { locked: !state.locked });
              }}
            >
              {state.locked ? "Unlock room" : "Lock room"}
            </button>
            <button
              type="button"
              disabled={!active}
              onClick={() => {
                void operate("room:extend", { seconds: 300 });
              }}
            >
              Extend by 5 minutes
            </button>
            <button
              type="button"
              className="danger"
              disabled={!active}
              onClick={() => {
                void operate("room:end");
              }}
            >
              End room
            </button>
          </div>
        )}
      </aside>
      <div className="conversation">
        <header className="conversation-header">
          <div>
            <h1>Room {roomCode}</h1>
            <p className="room-countdown">
              <span>Time remaining </span>
              <span
                className="timer"
                role="timer"
                aria-label="Time remaining"
                aria-live="off"
              >
                {expiry}
              </span>
              {state.locked ? " · Locked" : ""}
            </p>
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
        <p className="room-privacy subtle">
          No account needed. Room history is deleted on closure.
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
          <p role="status" className="notice">
            {notice}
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
