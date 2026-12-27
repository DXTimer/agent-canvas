/** Durable history. Native operation/authority receipts are deliberately excluded. */
export const CONVERSATION_HISTORY_BACKUP_TABLES = [
  {
    name: "conversation_items",
    columns: ["session_id", "item_key", "first_sequence", "last_sequence", "event_json"],
    keyColumns: ["session_id", "item_key"],
  },
  {
    name: "conversation_tool_output_chunks",
    columns: ["session_id", "item_key", "version", "chunk_index", "content"],
    keyColumns: ["session_id", "item_key", "version", "chunk_index"],
  },
  {
    name: "conversation_state",
    columns: ["session_id", "last_sequence", "active_turn_id", "catalog_json"],
    keyColumns: ["session_id"],
  },
  {
    name: "conversation_submissions",
    columns: ["session_id", "submission_id", "created_at", "record_json"],
    keyColumns: ["session_id", "submission_id"],
  },
  {
    name: "conversation_attachments",
    columns: ["attachment_id", "session_id", "record_json", "created_at"],
    keyColumns: ["attachment_id"],
  },
  {
    name: "conversation_answers",
    columns: ["session_id", "request_id", "intent_hash", "response_json"],
    keyColumns: ["session_id", "request_id"],
  },
  {
    name: "conversation_hidden_turns",
    columns: ["session_id", "thread_id", "turn_id", "hidden_at"],
    keyColumns: ["session_id", "thread_id", "turn_id"],
  },
  {
    name: "session_source_control_links",
    columns: ["session_id", "identity", "record_json", "linked_at"],
    keyColumns: ["session_id", "identity"],
  },
  {
    name: "workflow_authoring_proposals",
    columns: [
      "id",
      "goal",
      "host_id",
      "runtime_adapter",
      "provider_instance_id",
      "workflow_id",
      "base_revision",
      "base_layout_revision",
      "session_id",
      "launch_operation_id",
      "revision",
      "executable_json",
      "layout_json",
      "mutations_json",
      "saved_workflow_id",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
] as const;

/** Attachment bytes live outside the portable database; never export a usable host path. */
export function portableConversationHistory(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(portableConversationHistory);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const attachment = ["image", "local_image", "resource"].includes(String(record.type));
  return Object.fromEntries(
    Object.entries(record)
      .filter(([key]) => !attachment || !["path", "uri", "url"].includes(key))
      .map(([key, entry]) => [key, portableConversationHistory(entry)]),
  );
}
