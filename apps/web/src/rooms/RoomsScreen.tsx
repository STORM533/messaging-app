import { Room } from "./ActiveRoom";
import { useState, type FormEvent } from "react";
import { ApiError, problem, request } from "../api/client";
import type { Message } from "../messaging/messages";

export interface State {
  roomCode: string;
  hostGuestId: string;
  members: string[];
  guestNumbers?: Record<string, number>;
  expiresAt: number;
  locked: boolean;
}
export interface Seat extends State {
  guestId: string;
  guestToken: string;
}
export interface RoomMessage extends Message {
  guestId: string;
  guestNumber?: number;
}
const closeText: Record<string, string> = {
  ended: "The host ended the room.",
  removed: "The host removed you from the room.",
  empty: "You left the room.",
  left: "You left the room.",
  expired: "This room has expired.",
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
          ? "This room isn’t available."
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
          setNotice(closeText[reason] ?? "This room isn’t available.");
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
            <p className="subtle">
              Codes are 8 characters: letters A–Z and digits 2–7.
            </p>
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
