export function HostControls({
  host,
  active,
  locked,
  operate,
  confirmEnd,
}: {
  host: boolean;
  active: boolean;
  locked: boolean;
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
            Extend by 5 minutes
          </button>
          <button
            type="button"
            className="danger"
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
