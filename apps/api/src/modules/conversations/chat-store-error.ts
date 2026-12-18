export class ChatStoreError extends Error {
  constructor(
    readonly code:
      | "not_found"
      | "chat_unavailable"
      | "invalid_chat"
      | "invalid_cursor"
      | "message_id_conflict"
      | "edit_expired"
      | "revision_conflict"
      | "group_full"
      | "recipient_not_found"
      | "ambiguous_name",
  ) {
    super(code);
  }
}
