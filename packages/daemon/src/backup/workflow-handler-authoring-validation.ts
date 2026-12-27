import { workflowScriptCheckSchema, workflowCanonicalDigest } from "@agent-canvas/shared";
import {
  workflowAuthoredExecutableDocumentSchema,
  workflowLocalHandlerDefinitionSchema,
} from "@agent-canvas/shared/schemas/workflow-authoring";

/** Validate portable authoring history before opening the restore transaction. */
export function validatePortableWorkflowHandlerAuthoring(tables: Record<string, unknown>) {
  type Row = Record<string, unknown>;
  const rows = (table: string) => (tables[table] ?? []) as Row[];
  const parse = (value: unknown) => JSON.parse(String(value));
  const versions = new Map(
    rows("workflow_versions").map((row) => [`${row.workflow_id}@${row.version}`, row]),
  );
  const records = new Set(rows("workflow_records").map((row) => row.id));
  const owners = new Map(
    rows("workflow_private_handlers").map((row) => [row.workflow_id, row.owner_workflow_id]),
  );
  const library = new Map(
    rows("workflow_handler_library_versions").map((row) => [`${row.id}@${row.version}`, row]),
  );
  for (const row of rows("workflow_private_handlers")) {
    if (
      !records.has(row.workflow_id) ||
      !records.has(row.owner_workflow_id) ||
      row.workflow_id === row.owner_workflow_id ||
      owners.has(row.owner_workflow_id)
    )
      throw new Error("Backup private handler ownership is invalid.");
  }
  for (const row of library.values()) {
    const definition = workflowLocalHandlerDefinitionSchema.parse(parse(row.definition_json));
    if (workflowCanonicalDigest(definition) !== row.digest)
      throw new Error("Backup library handler digest does not match its definition.");
  }
  for (const row of rows("workflow_version_sources")) {
    if (!versions.has(`${row.workflow_id}@${row.version}`))
      throw new Error("Backup authoring source has no immutable workflow version.");
    workflowAuthoredExecutableDocumentSchema.parse(parse(row.source_json));
    const handlers = parse(row.handlers_json);
    if (!Array.isArray(handlers)) throw new Error("Backup handler manifest is invalid.");
    for (const handler of handlers) {
      const version = versions.get(`${handler.workflowId}@${handler.version}`);
      if (
        !version ||
        version.digest !== handler.digest ||
        owners.get(handler.workflowId) !== row.workflow_id
      )
        throw new Error("Backup handler manifest has an unresolved or foreign version.");
      if (
        handler.library &&
        library.get(`${handler.library.id}@${handler.library.version}`)?.digest !==
          handler.library.digest
      )
        throw new Error("Backup handler library provenance is unresolved.");
    }
  }
  for (const row of rows("workflow_script_checks")) {
    workflowScriptCheckSchema.parse(parse(row.request_json).check);
    if (!["running", "passed", "failed", "blocked", "cancelled"].includes(String(row.status)))
      throw new Error("Backup script check status is invalid.");
    if (row.result_json) parse(row.result_json);
  }
  for (const row of rows("workflow_handler_publications")) {
    parse(row.request_json);
    parse(row.result_json);
  }
}
