import { createHash, randomUUID } from "node:crypto";
import {
  applyWorkflowDraftMutations,
  canonicalWorkflowJson,
  validateWorkflowDraft,
  type CreateWorkflowAuthoringProposalRequest,
  type UpdateWorkflowAuthoringProposalRequest,
  type WorkflowActor,
  type WorkflowAuthoringProposal,
  type WorkflowAuthoredExecutableDocument,
  type WorkflowDraftMutation,
  type WorkflowLayout,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import type { WorkflowStore } from "./store";

type Db = {
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): unknown;
  };
  exec(sql: string): unknown;
};

type Row = {
  id: string;
  goal: string;
  host_id: string;
  runtime_adapter: WorkflowAuthoringProposal["runtimeAdapter"];
  provider_instance_id: string;
  workflow_id: string | null;
  base_revision: number | null;
  base_layout_revision: number | null;
  session_id: string | null;
  launch_operation_id: string | null;
  revision: number;
  executable_json: string | null;
  layout_json: string | null;
  mutations_json: string;
  saved_workflow_id: string | null;
  created_at: string;
  updated_at: string;
};

const decode = (row: Row): WorkflowAuthoringProposal => {
  const executable = row.executable_json
    ? (JSON.parse(row.executable_json) as WorkflowAuthoredExecutableDocument)
    : undefined;
  const layout = row.layout_json ? (JSON.parse(row.layout_json) as WorkflowLayout) : undefined;
  return {
    id: row.id,
    goal: row.goal,
    hostId: row.host_id,
    runtimeAdapter: row.runtime_adapter,
    providerInstanceId: row.provider_instance_id,
    ...(row.workflow_id ? { workflowId: row.workflow_id } : {}),
    ...(row.base_revision !== null ? { baseRevision: row.base_revision } : {}),
    ...(row.base_layout_revision !== null ? { baseLayoutRevision: row.base_layout_revision } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    ...(row.launch_operation_id ? { launchOperationId: row.launch_operation_id } : {}),
    revision: row.revision,
    ...(executable ? { executable } : {}),
    ...(layout ? { layout } : {}),
    mutations: JSON.parse(row.mutations_json) as WorkflowDraftMutation[],
    issues: executable && layout ? validateWorkflowDraft({ executable, layout }) : [],
    ...(row.saved_workflow_id ? { savedWorkflowId: row.saved_workflow_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

export function createWorkflowAuthoringProposalStore(
  db: Db,
  workflows: WorkflowStore,
  now = () => new Date().toISOString(),
  assertLocalWritable: (action: string) => void = () => undefined,
  validation?: {
    read: (
      workflowId: string,
      executable: WorkflowAuthoredExecutableDocument,
      layout: WorkflowLayout,
    ) => Pick<WorkflowAuthoringProposal, "issues" | "readiness">;
    changed: (
      workflowId: string,
      executable: WorkflowAuthoredExecutableDocument,
      layout: WorkflowLayout,
    ) => void;
  },
) {
  const get = (id: string) => {
    const row = db.prepare("SELECT * FROM workflow_authoring_proposals WHERE id = ?").get(id) as
      | Row
      | undefined;
    if (!row) throw httpError(404, `Authoring proposal ${id} does not exist.`);
    const proposal = decode(row);
    if (proposal.executable?.documentSchemaVersion === 5)
      proposal.handlerReferences = (proposal.executable.localHandlers ?? []).map((handler) => ({
        title: handler.title,
        reference: { kind: "local", id: handler.id },
      }));
    if (validation && proposal.executable && proposal.layout) {
      Object.assign(
        proposal,
        validation.read(
          proposal.workflowId ?? `authored-${proposal.id}`,
          proposal.executable,
          proposal.layout,
        ),
      );
    } else if (proposal.executable?.documentSchemaVersion === 5) {
      proposal.issues.push(
        ...workflows.compileWorkflowDraft(
          proposal.workflowId ?? `authored-${proposal.id}`,
          proposal.executable,
        ).issues,
      );
    }
    return proposal;
  };
  const list = () =>
    (
      db
        .prepare(
          "SELECT * FROM workflow_authoring_proposals WHERE saved_workflow_id IS NULL ORDER BY updated_at DESC",
        )
        .all() as Row[]
    ).map((row) => get(row.id));
  const create = (request: CreateWorkflowAuthoringProposalRequest, idempotencyKey?: string) => {
    assertLocalWritable("Create workflow authoring proposal");
    const id = idempotencyKey
      ? `proposal-${createHash("sha256")
          .update(canonicalWorkflowJson([request.workflowId ?? null, idempotencyKey]))
          .digest("hex")}`
      : randomUUID();
    const previous = db.prepare("SELECT * FROM workflow_authoring_proposals WHERE id=?").get(id) as
      | Row
      | undefined;
    if (previous) {
      if (
        previous.goal !== request.goal ||
        previous.host_id !== request.hostId ||
        previous.runtime_adapter !== request.runtimeAdapter ||
        previous.provider_instance_id !== request.providerInstanceId ||
        previous.workflow_id !== (request.workflowId ?? null) ||
        previous.base_revision !== (request.expectedRevision ?? null) ||
        previous.base_layout_revision !== (request.expectedLayoutRevision ?? null)
      )
        throw httpError(409, "Authoring idempotency key belongs to a different request.");
      return get(id);
    }
    const draft = request.workflowId ? workflows.getWorkflowDraft(request.workflowId) : undefined;
    if (request.workflowId && !draft)
      throw httpError(404, `Workflow draft ${request.workflowId} does not exist.`);
    if (
      draft &&
      (draft.revision !== request.expectedRevision ||
        draft.layoutRevision !== request.expectedLayoutRevision)
    ) {
      throw httpError(409, "Workflow draft changed. Reload before starting authoring.");
    }
    const at = now();
    db.prepare(
      `INSERT INTO workflow_authoring_proposals
      (id, goal, host_id, runtime_adapter, provider_instance_id, workflow_id,
       base_revision, base_layout_revision, revision, executable_json, layout_json,
       mutations_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, '[]', ?, ?)`,
    ).run(
      id,
      request.goal,
      request.hostId,
      request.runtimeAdapter,
      request.providerInstanceId,
      request.workflowId ?? null,
      draft?.revision ?? null,
      draft?.layoutRevision ?? null,
      draft ? canonicalWorkflowJson(draft.executable) : null,
      draft ? canonicalWorkflowJson(draft.layout) : null,
      at,
      at,
    );
    return get(id);
  };
  const update = (id: string, request: UpdateWorkflowAuthoringProposalRequest) => {
    assertLocalWritable("Update workflow authoring proposal");
    const before = get(id);
    if (before.savedWorkflowId) throw httpError(409, "Proposal has already been saved.");
    if (before.revision !== request.expectedRevision)
      throw httpError(409, "Proposal changed. Reload it before editing.");
    if (before.workflowId && (request.executable || request.layout)) {
      throw httpError(400, "Edit an existing workflow proposal using draft mutations.");
    }
    if (!request.executable && !request.layout && !request.mutations?.length) {
      throw httpError(400, "Provide a candidate or mutations.");
    }
    if (request.layout && !request.executable && !before.executable) {
      throw httpError(400, "Submit a workflow candidate before its layout.");
    }
    let executable = request.executable ?? before.executable;
    let layout = request.layout ?? before.layout ?? { steps: [], groups: [] };
    if (request.mutations) {
      if (!executable)
        throw httpError(400, "Submit a workflow candidate before editing its graph.");
      try {
        ({ executable, layout } = applyWorkflowDraftMutations(
          { executable, layout },
          request.mutations,
          {
            actor: { kind: "system", id: `proposal:${id}` },
            at: now(),
          },
        ));
      } catch (error) {
        throw httpError(422, error instanceof Error ? error.message : String(error));
      }
    }
    const result = db
      .prepare(
        `UPDATE workflow_authoring_proposals SET
      executable_json = ?, layout_json = ?, mutations_json = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND revision = ? AND saved_workflow_id IS NULL`,
      )
      .run(
        executable ? canonicalWorkflowJson(executable) : null,
        canonicalWorkflowJson(layout),
        canonicalWorkflowJson([...before.mutations, ...(request.mutations ?? [])]),
        now(),
        id,
        before.revision,
      ) as { changes?: number };
    if (result.changes === 0) throw httpError(409, "Proposal changed. Reload it before editing.");
    const updated = get(id);
    if (updated.executable && updated.layout)
      validation?.changed(
        updated.workflowId ?? `authored-${id}`,
        updated.executable,
        updated.layout,
      );
    return updated;
  };
  const bindLaunch = (
    id: string,
    operationId: string,
    sessionId: string,
    replaceTerminal = false,
  ) => {
    assertLocalWritable("Bind workflow authoring session");
    const proposal = get(id);
    if (
      proposal.launchOperationId &&
      proposal.launchOperationId !== operationId &&
      !replaceTerminal
    ) {
      throw httpError(409, "Proposal already has an authoring session.");
    }
    db.prepare(
      "UPDATE workflow_authoring_proposals SET launch_operation_id = ?, session_id = ?, updated_at = ? WHERE id = ?",
    ).run(operationId, sessionId, now(), id);
    return get(id);
  };
  const rebase = (id: string, expectedRevision: number) => {
    assertLocalWritable("Rebase workflow authoring proposal");
    const before = get(id);
    if (!before.workflowId || before.savedWorkflowId)
      throw httpError(409, "Only an unsaved edit proposal can be updated from a workflow draft.");
    if (before.revision !== expectedRevision)
      throw httpError(409, "Proposal changed. Reload it before updating.");
    const current = workflows.getWorkflowDraft(before.workflowId);
    if (!current) throw httpError(404, "The saved workflow is unavailable.");
    let candidate: { executable: WorkflowAuthoredExecutableDocument; layout: WorkflowLayout };
    try {
      candidate = applyWorkflowDraftMutations(
        { executable: current.executable, layout: current.layout },
        before.mutations,
        {
          actor: { kind: "system", id: `proposal:${id}` },
          at: now(),
        },
      );
    } catch (error) {
      throw httpError(
        409,
        `Proposal edits conflict with the latest draft: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const result = db
      .prepare(
        `UPDATE workflow_authoring_proposals SET base_revision = ?, base_layout_revision = ?,
      executable_json = ?, layout_json = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND revision = ? AND saved_workflow_id IS NULL`,
      )
      .run(
        current.revision,
        current.layoutRevision,
        canonicalWorkflowJson(candidate.executable),
        canonicalWorkflowJson(candidate.layout),
        now(),
        id,
        before.revision,
      ) as { changes?: number };
    if (result.changes === 0) throw httpError(409, "Proposal changed. Reload it before updating.");
    return get(id);
  };
  const save = (id: string, expectedRevision: number, actor: WorkflowActor) => {
    assertLocalWritable("Save workflow authoring proposal");
    db.exec("BEGIN IMMEDIATE");
    try {
      const proposal = get(id);
      if (proposal.savedWorkflowId) {
        db.exec("COMMIT");
        return proposal;
      }
      if (proposal.revision !== expectedRevision)
        throw httpError(409, "Proposal changed. Reload before saving.");
      if (!proposal.executable || !proposal.layout)
        throw httpError(422, "The agent has not proposed a graph yet.");
      const errors = proposal.issues
        .filter(
          (issue) =>
            issue.severity === "error" &&
            ![
              "workflow_schema_v4_runtime_unavailable",
              "workflow_schema_v5_runtime_unavailable",
            ].includes(issue.code),
        )
        .filter(
          (issue) =>
            !issue.stage &&
            ![
              "workflow_version_unresolved",
              "handler_source_unresolved",
              "handler_source_uncompiled",
            ].includes(issue.code),
        );
      if (errors.length)
        throw httpError(
          422,
          `Resolve graph errors before saving: ${errors.map((issue) => issue.message).join(" ")}`,
        );
      const workflowId = proposal.workflowId ?? `authored-${id}`;
      if (proposal.workflowId) {
        const current = workflows.getWorkflowDraft(workflowId);
        if (
          !current ||
          current.revision !== proposal.baseRevision ||
          current.layoutRevision !== proposal.baseLayoutRevision
        ) {
          throw httpError(
            409,
            "Saved workflow changed since authoring began. Update the proposal against the latest draft.",
          );
        }
        if (proposal.mutations.length)
          workflows.mutateWorkflowDraft({
            workflowId,
            expectedRevision: current.revision,
            expectedLayoutRevision: current.layoutRevision,
            idempotencyKey: `proposal:${id}`,
            mutations: proposal.mutations,
            actor,
          });
      } else {
        workflows.createWorkflowDraft({
          workflowId,
          executable: proposal.executable,
          layout: proposal.layout,
          actor,
        });
      }
      db.prepare(
        "UPDATE workflow_authoring_proposals SET saved_workflow_id = ?, updated_at = ? WHERE id = ?",
      ).run(workflowId, now(), id);
      const saved = get(id);
      db.exec("COMMIT");
      return saved;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  return { create, get, list, update, bindLaunch, rebase, save };
}
