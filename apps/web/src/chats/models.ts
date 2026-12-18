import type { Profile } from "../account/session";
import type { Message } from "../messaging/messages";

export interface Chat {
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
export interface ChatMessage extends Message {
  chatId: string;
  senderId: string;
  editedAt?: string;
  deletedAt?: string;
}
export interface Receipt {
  chatId: string;
  userId: string;
  lastDeliveredId: string | null;
  lastReadId: string | null;
  updatedAt: string;
}
export interface History {
  mutationCount: number;
  blocked: boolean;
  messages: ChatMessage[];
  nextCursor: string | null;
  receipts: Receipt[];
}

export function participantNames(chat: Chat, profile: Profile) {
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

export function title(chat: Chat, profile: Profile) {
  const other = chat.members.find((member) => member !== profile.id);
  return (
    chat.name ??
    `Chat with ${other ? participantNames(chat, profile)(other) : "you"}`
  );
}
