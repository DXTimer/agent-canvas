import {
  canonicalWorkflowJson,
  workflowCanonicalDigest,
  validateWorkflowHandlerDefinition,
  type WorkflowActor,
  type WorkflowAuthoredExecutableDocument,
  type WorkflowCompiledHandler,
  type WorkflowHandlerLibraryVersion,
  type WorkflowLocalHandlerDefinition,
} from "@agent-canvas/shared";
import type { WorkflowDatabase } from "./store";

/** Call mutations only inside the owning workflow store's transaction. */
export function createWorkflowHandlerAuthoringStore(db: WorkflowDatabase) {
  const listLibrary = (): WorkflowHandlerLibraryVersion[] =>
    (
      db
        .prepare("SELECT * FROM workflow_handler_library_versions ORDER BY title, id, version DESC")
        .all() as Record<string, unknown>[]
    ).map((row) => ({
      id: String(row.id),
      version: Number(row.version),
      digest: String(row.digest),
      title: String(row.title),
      definition: JSON.parse(String(row.definition_json)),
      publishedAt: String(row.published_at),
    }));

  const persistHandlers = (
    ownerId: string,
    sourceRevision: number,
    handlers: readonly WorkflowCompiledHandler[],
    actor: WorkflowActor,
    at: string,
  ) => {
    for (const handler of handlers) {
      const version = handler.version;
      const prior = db
        .prepare(
          "SELECT owner_workflow_id, handler_key FROM workflow_private_handlers WHERE workflow_id = ?",
        )
        .get(version.workflowId) as Record<string, unknown> | undefined;
      const record = db
        .prepare("SELECT id FROM workflow_records WHERE id = ?")
        .get(version.workflowId);
      if (
        (record && !prior) ||
        (prior && (prior.owner_workflow_id !== ownerId || prior.handler_key !== handler.key))
      )
        throw new Error("Private handler identity is already owned by another workflow.");
      db.prepare(
        `INSERT OR IGNORE INTO workflow_records
        (id,title,description,active_version,created_by_json,created_at,updated_at) VALUES(?,?,NULL,NULL,?,?,?)`,
      ).run(version.workflowId, version.executable.title, canonicalWorkflowJson(actor), at, at);
      db.prepare(
        "INSERT OR IGNORE INTO workflow_private_handlers(workflow_id,owner_workflow_id,handler_key,created_at) VALUES(?,?,?,?)",
      ).run(version.workflowId, ownerId, handler.key, at);
      const existing = db
        .prepare(
          "SELECT digest, executable_json FROM workflow_versions WHERE workflow_id=? AND version=?",
        )
        .get(version.workflowId, version.version) as Record<string, unknown> | undefined;
      if (
        existing &&
        (existing.digest !== version.digest ||
          existing.executable_json !== version.executableSnapshot)
      )
        throw new Error("Private handler version changed during activation.");
      if (!existing)
        db.prepare(
          `INSERT INTO workflow_versions
        (workflow_id,version,schema_version,digest,source_draft_revision,executable_json,activated_by_json,activated_at)
        VALUES(?,?,?,?,?,?,?,?)`,
        ).run(
          version.workflowId,
          version.version,
          version.executable.documentSchemaVersion,
          version.digest,
          sourceRevision,
          version.executableSnapshot,
          canonicalWorkflowJson(actor),
          at,
        );
      // These versions are callable dependencies, never independently active deployments.
    }
  };

  const persistSource = (
    workflowId: string,
    version: number,
    source: WorkflowAuthoredExecutableDocument,
    handlers: readonly WorkflowCompiledHandler[],
  ) => {
    db.prepare(
      "INSERT OR IGNORE INTO workflow_version_sources(workflow_id,version,source_json,handlers_json) VALUES(?,?,?,?)",
    ).run(
      workflowId,
      version,
      canonicalWorkflowJson(source),
      canonicalWorkflowJson(
        handlers.map((handler) => ({
          key: handler.key,
          workflowId: handler.version.workflowId,
          version: handler.version.version,
          digest: handler.version.digest,
          ...(handler.library ? { library: handler.library } : {}),
        })),
      ),
    );
  };
  const getSource = (
    workflowId: string,
    version: number,
  ): WorkflowAuthoredExecutableDocument | undefined => {
    const row = db
      .prepare("SELECT source_json FROM workflow_version_sources WHERE workflow_id=? AND version=?")
      .get(workflowId, version) as Record<string, unknown> | undefined;
    return row ? JSON.parse(String(row.source_json)) : undefined;
  };
  const listOwned = (ownerId: string) =>
    db
      .prepare(
        "SELECT workflow_id,handler_key FROM workflow_private_handlers WHERE owner_workflow_id=? ORDER BY handler_key",
      )
      .all(ownerId);

  const publish = (input: {
    id: string;
    expectedVersion: number;
    definition: WorkflowLocalHandlerDefinition;
    actor: WorkflowActor;
    at: string;
  }) => {
    const issues = validateWorkflowHandlerDefinition(input.definition);
    if (issues.some((issue) => issue.severity === "error"))
      throw new Error(issues.map((issue) => issue.message).join(" "));
    const versions = listLibrary().filter((version) => version.id === input.id);
    const current = Math.max(0, ...versions.map((version) => version.version));
    if (current !== input.expectedVersion)
      throw new Error("Library handler changed. Reload before publishing.");
    const digest = workflowCanonicalDigest(input.definition);
    const matching = versions.find((version) => version.digest === digest);
    if (matching) return matching;
    const version = {
      id: input.id,
      version: current + 1,
      digest,
      title: input.definition.title,
      definition: structuredClone(input.definition),
      publishedAt: input.at,
    };
    db.prepare(
      "INSERT INTO workflow_handler_library_versions(id,version,digest,title,definition_json,published_by_json,published_at) VALUES(?,?,?,?,?,?,?)",
    ).run(
      version.id,
      version.version,
      digest,
      version.title,
      canonicalWorkflowJson(version.definition),
      canonicalWorkflowJson(input.actor),
      input.at,
    );
    return version;
  };
  return { listLibrary, persistHandlers, persistSource, getSource, listOwned, publish };
}
