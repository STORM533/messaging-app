import type { Dispatch, FormEvent, SetStateAction } from "react";
import type { Profile } from "../account/session";
import { Dialog } from "../ui/Dialog";
import { GroupControls } from "./GroupControls";
import type { Chat, ChatMessage } from "./models";

export function ModerationDialogs({
  showPeople,
  setShowPeople,
  chat,
  profile,
  displayName,
  online,
  confirmBlock,
  setConfirmBlock,
  reporting,
  setReporting,
  reportMessage,
  setReportMessage,
  reason,
  setReason,
  moderating,
  error,
  changeBlock,
  submitReport,
  messages,
  refresh,
}: {
  showPeople: boolean;
  setShowPeople: Dispatch<SetStateAction<boolean>>;
  chat: Chat;
  profile: Profile;
  displayName: (id: string) => string;
  online: Record<string, boolean>;
  confirmBlock: boolean;
  setConfirmBlock: Dispatch<SetStateAction<boolean>>;
  reporting: boolean;
  setReporting: Dispatch<SetStateAction<boolean>>;
  reportMessage: string;
  setReportMessage: Dispatch<SetStateAction<string>>;
  reason: string;
  setReason: Dispatch<SetStateAction<string>>;
  moderating: boolean;
  error: string;
  changeBlock: () => Promise<void>;
  submitReport: (event: FormEvent) => Promise<void>;
  messages: ChatMessage[];
  refresh: () => void;
}) {
  return (
    <>
      {showPeople && (
        <Dialog
          className="people-panel"
          labelledBy="people-heading"
          onClose={() => setShowPeople(false)}
        >
          <h2 id="people-heading">People</h2>
          {error && !confirmBlock && !reporting && (
            <p role="alert" className="field-error">
              {error}
            </p>
          )}
          <button type="button" onClick={() => setShowPeople(false)}>
            Close
          </button>
          <ul className="participants">
            {chat.members.map((id) => (
              <li key={id}>
                <span>{displayName(id)}</span>
                <span className="subtle">
                  {chat.type === "group" &&
                    (id === chat.createdBy ? "Creator · " : "Member · ")}
                  {chat.blocked
                    ? "Presence hidden"
                    : online[id]
                      ? "Online"
                      : "Offline"}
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
                <button type="button" onClick={() => setConfirmBlock(true)}>
                  Block
                </button>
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
              <Dialog
                labelledBy="block-heading"
                onClose={() => setConfirmBlock(false)}
              >
                <h2 id="block-heading">Block this participant?</h2>
                {error && (
                  <p role="alert" className="field-error">
                    {error}
                  </p>
                )}
                <p>
                  Neither of you can send or edit messages, see presence or
                  exchange receipts in this chat while blocked. History stays.
                  Shared groups are unaffected.
                </p>
                <button
                  type="button"
                  className="danger"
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
              </Dialog>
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
        </Dialog>
      )}
      {reporting && (
        <Dialog
          className="moderation-report"
          labelledBy="report-heading"
          onClose={() => {
            setReporting(false);
            setReason("");
            setReportMessage("");
          }}
        >
          <form onSubmit={(event) => void submitReport(event)}>
            <h2 id="report-heading">
              Report {reportMessage ? "message" : "conversation"}
            </h2>
            {error && (
              <p role="alert" className="field-error">
                {error}
              </p>
            )}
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
        </Dialog>
      )}
    </>
  );
}
