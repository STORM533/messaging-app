export function HostControls({
  host,
  active,
  locked,
  guests,
  operate,
  confirmEnd,
}: {
  host: boolean;
  active: boolean;
  locked: boolean;
  guests: { id: string; name: string }[];
  operate: (event: string, extra?: object) => Promise<void>;
  confirmEnd: () => void;
}) {
  return (
    <div className="room-host-bar">
      {host && (
        <div className="room-controls">
          <button
            type="button"
            disabled={!active}
            aria-pressed={locked}
            onClick={() => {
              void operate("room:lock", { locked: !locked });
            }}
          >
            {locked ? "Unlock room" : "Lock room"}
          </button>
          <button
            type="button"
            disabled={!active}
            onClick={() => {
              void operate("room:extend", { seconds: 300 });
            }}
          >
            Extend +5 min
          </button>
          {guests.map(({ id, name }) => (
            <button
              key={id}
              type="button"
              disabled={!active}
              aria-label={`Remove ${name}`}
              onClick={() => {
                void operate("room:remove", { guestId: id });
              }}
            >
              Remove {name}
            </button>
          ))}
          <button
            type="button"
            disabled={!active}
            onClick={() => {
              confirmEnd();
            }}
          >
            End room
          </button>
        </div>
      )}
      {!host && <p className="subtle">Only the host can manage this room.</p>}
    </div>
  );
}
