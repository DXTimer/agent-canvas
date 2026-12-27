export const WORKFLOW_HANDLER_AUTHORING_BACKUP_TABLES = [
  {
    name: "workflow_private_handlers",
    columns: ["workflow_id", "owner_workflow_id", "handler_key", "created_at"],
    keyColumns: ["workflow_id"],
  },
  {
    name: "workflow_version_sources",
    columns: ["workflow_id", "version", "source_json", "handlers_json"],
    keyColumns: ["workflow_id", "version"],
  },
  {
    name: "workflow_handler_library_versions",
    columns: [
      "id",
      "version",
      "digest",
      "title",
      "definition_json",
      "published_by_json",
      "published_at",
    ],
    keyColumns: ["id", "version"],
  },
  {
    name: "workflow_handler_publications",
    columns: ["idempotency_key", "request_json", "result_json", "created_at"],
    keyColumns: ["idempotency_key"],
  },
  {
    name: "workflow_script_checks",
    columns: [
      "id",
      "scope_id",
      "request_digest",
      "request_json",
      "status",
      "execution_id",
      "result_json",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
] as const;
