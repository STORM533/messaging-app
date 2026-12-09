import type { Dispatch, SetStateAction, FormEvent } from "react";
import { Dialog } from "../ui/Dialog";
import type { Profile } from "./session";
export function AccountControls({
  profile,
  editing,
  setEditing,
  name,
  setName,
  saving,
  error,
  setError,
  saveName,
  logout,
}: {
  profile: Profile;
  editing: boolean;
  setEditing: Dispatch<SetStateAction<boolean>>;
  name: string;
  setName: Dispatch<SetStateAction<string>>;
  saving: boolean;
  error: string;
  setError: Dispatch<SetStateAction<string>>;
  saveName: (event: FormEvent) => Promise<void>;
  logout: () => Promise<void>;
}) {
  return (
    <div className="account">
      <span className="account-name">
        {profile.displayName ?? profile.email}
      </span>
      <button
        type="button"
        className="quiet"
        onClick={() => {
          setName(profile.displayName ?? "");
          setError("");
          setEditing(true);
        }}
      >
        Account
      </button>
      {editing && (
        <Dialog
          labelledBy="account-heading"
          onClose={() => {
            if (!saving) {
              setEditing(false);
              setError("");
            }
          }}
        >
          <form onSubmit={(event) => void saveName(event)}>
            <h2 id="account-heading">Change display name</h2>
            <p>Current name: {profile.displayName ?? profile.email}</p>
            {error && (
              <p role="alert" className="notice error field-error">
                {error}
              </p>
            )}
            <label>
              Display name
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={200}
                required
                autoFocus
              />
            </label>
            <div className="button-row">
              <button type="submit" className="primary" disabled={saving}>
                Save name
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setEditing(false);
                  setError("");
                }}
              >
                Cancel
              </button>
              <button type="button" onClick={() => void logout()}>
                Sign out
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </div>
  );
}
