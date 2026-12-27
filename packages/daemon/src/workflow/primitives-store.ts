import { createHash, randomUUID } from "node:crypto";
import {
  canonicalWorkflowJson,
  validateWorkflowJsonValue,
  validateWorkflowJsonSchemaDefinition,
  workflowPrimitiveDeclarationsSchema,
  workflowPrimitiveEventSchema,
  workflowPrimitiveEntityKey,
  workflowStateAddressSchema,
  workflowStateCommitSchema,
  type WorkflowActor,
  type WorkflowPrimitiveDeclarations,
  type WorkflowPrimitiveEvent,
  type WorkflowPrimitiveReceipt,
  type WorkflowPrimitiveInstance,
  type WorkflowStateAddress,
  type WorkflowStateRecord,
  type WorkflowStateHistoryRecord,
  type WorkflowStateCommit,
  type WorkflowStateCommitResult,
  type WorkflowApprovalSnapshot,
  type WorkflowPrimitiveApproval,
  type WorkflowArtifactRevision,
  type WorkflowSchedule,
} from "@agent-canvas/shared";

type Row = Record<string, unknown>;
export type WorkflowPrimitivesDatabase = {
  readonly inTransaction: boolean;
  exec(sql: string): unknown;
  prepare(sql: string): {
    get(...values: unknown[]): unknown;
    all(...values: unknown[]): unknown[];
    run(...values: unknown[]): { changes: number };
  };
};
export class WorkflowPrimitiveError extends Error {
  constructor(
    readonly code:
      | "invalid"
      | "conflict"
      | "unknown"
      | "paused"
      | "stale_approval"
      | "lease_lost"
      | "queue_full",
    message: string,
  ) {
    super(message);
    this.name = "WorkflowPrimitiveError";
  }
}

/** Reject non-JSON values instead of allowing canonicalization to erase them. */
export function primitiveJson(value: unknown): string {
  const visit = (item: unknown, ancestors: Set<object>): void => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return;
    if (typeof item === "number" && Number.isFinite(item)) return;
    if (typeof item !== "object" || ancestors.has(item))
      throw new WorkflowPrimitiveError("invalid", "Expected acyclic JSON data.");
    if (
      !Array.isArray(item) &&
      Object.getPrototypeOf(item) !== Object.prototype &&
      Object.getPrototypeOf(item) !== null
    )
      throw new WorkflowPrimitiveError("invalid", "Expected a JSON object.");
    const nested = new Set(ancestors).add(item);
    if (Array.isArray(item)) {
      for (let index = 0; index < item.length; index++) {
        if (!Object.hasOwn(item, index))
          throw new WorkflowPrimitiveError("invalid", "Sparse arrays are not JSON data.");
        visit(item[index], nested);
      }
    } else
      for (const key of Reflect.ownKeys(item)) {
        const property = Object.getOwnPropertyDescriptor(item, key)!;
        if (typeof key !== "string" || !property.enumerable || !("value" in property))
          throw new WorkflowPrimitiveError("invalid", "Expected plain JSON properties.");
        visit(property.value, nested);
      }
  };
  visit(value, new Set());
  const packed = canonicalWorkflowJson(value);
  if (Buffer.byteLength(packed) > 8 * 1024 * 1024)
    throw new WorkflowPrimitiveError(
      "invalid",
      "Primitive payload exceeds 8 MiB; store large data as an artifact.",
    );
  return packed;
}
export const primitiveDigest = (value: unknown) =>
  `sha256:${createHash("sha256").update(primitiveJson(value)).digest("hex")}`;
const pack = canonicalWorkflowJson;
const unpack = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const addressValues = (value: WorkflowStateAddress) => [
  value.workflowId,
  value.scope,
  value.runId ?? "",
  value.namespace,
  value.key,
];
const stateWhere =
  "workflow_id = ? AND scope = ? AND run_id = ? AND namespace = ? AND entity_key = ?";

export function createWorkflowPrimitivesStore({
  db,
  now = () => new Date().toISOString(),
  newId = randomUUID,
}: {
  db: WorkflowPrimitivesDatabase;
  now?: () => string;
  newId?: () => string;
}) {
  const assertTransactionOwnership = () => {
    if (db.inTransaction)
      throw new WorkflowPrimitiveError(
        "invalid",
        "Primitive operations require transaction ownership.",
      );
  };
  const transaction = <T>(work: () => T): T => {
    assertTransactionOwnership();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const actorCheck = (actor: WorkflowActor) => {
    if (!["human", "agent", "system"].includes(actor.kind) || !actor.id?.trim())
      throw new WorkflowPrimitiveError("invalid", "A trusted actor is required.");
  };
  const audit = (
    workflowId: string,
    runId: string | undefined,
    action: string,
    actor: WorkflowActor,
    details: unknown,
  ) => {
    actorCheck(actor);
    db.prepare("INSERT INTO workflow_primitive_audit VALUES(?,?,?,?,?,?,?)").run(
      newId(),
      workflowId,
      runId ?? null,
      action,
      pack(actor),
      primitiveJson(details),
      now(),
    );
  };
  const definition = (workflowId: string, version?: number) => {
    const row = db
      .prepare(
        `SELECT * FROM workflow_primitive_definitions WHERE workflow_id = ? AND ${version === undefined ? "active = 1" : "version = ?"}`,
      )
      .get(workflowId, ...(version === undefined ? [] : [version])) as Row | undefined;
    if (!row)
      throw new WorkflowPrimitiveError("unknown", "Workflow primitive definition is unavailable.");
    return {
      version: Number(row.version),
      declarations: unpack<WorkflowPrimitiveDeclarations>(row.declarations_json),
      digest: String(row.digest),
    };
  };
  const instanceFromRow = (row: Row): WorkflowPrimitiveInstance => ({
    runId: String(row.run_id),
    workflowId: String(row.workflow_id),
    workflowVersion: Number(row.workflow_version),
    key: String(row.entity_key),
    phase: row.phase as WorkflowPrimitiveInstance["phase"],
    processedSequence: Number(row.processed_sequence),
    ...(row.handler_fence
      ? {
          handlerFence: String(row.handler_fence),
          handlerLeaseUntil: String(row.handler_lease_until),
          handlerThroughSequence: Number(row.handler_through_sequence),
        }
      : {}),
    ...(row.snapshot_json ? { snapshot: unpack<WorkflowApprovalSnapshot>(row.snapshot_json) } : {}),
    ...(row.diagnostic ? { diagnostic: String(row.diagnostic) } : {}),
    createdAt: String(row.created_at),
  });
  const getInstance = (runId: string) => {
    const row = db
      .prepare("SELECT * FROM workflow_primitive_instances WHERE run_id = ?")
      .get(runId) as Row | undefined;
    return row ? instanceFromRow(row) : undefined;
  };
  const requireInstance = (runId: string) => {
    const instance = getInstance(runId);
    if (!instance) throw new WorkflowPrimitiveError("unknown", "Unknown workflow instance.");
    return instance;
  };
  const listInstances = (workflowId: string) =>
    (
      db
        .prepare(
          "SELECT * FROM workflow_primitive_instances WHERE workflow_id = ? ORDER BY created_at, run_id",
        )
        .all(workflowId) as Row[]
    ).map(instanceFromRow);
  const stateFromRow = (row: Row): WorkflowStateRecord => ({
    workflowId: String(row.workflow_id),
    scope: row.scope as "run" | "workflow",
    ...(row.run_id ? { runId: String(row.run_id) } : {}),
    namespace: String(row.namespace),
    key: String(row.entity_key),
    revision: Number(row.revision),
    value: unpack(row.value_json),
    digest: String(row.digest),
    updatedAt: String(row.updated_at),
  });
  const readState = (raw: WorkflowStateAddress): WorkflowStateRecord | undefined => {
    const address = workflowStateAddressSchema.parse(raw);
    const row = db
      .prepare(`SELECT * FROM workflow_state_records WHERE ${stateWhere}`)
      .get(...addressValues(address)) as Row | undefined;
    return row ? stateFromRow(row) : undefined;
  };
  const listState = (workflowId: string, runId?: string) =>
    (
      db
        .prepare(
          `SELECT * FROM workflow_state_records WHERE workflow_id = ?${runId ? " AND (scope = 'workflow' OR run_id = ?)" : ""} ORDER BY scope, namespace, entity_key`,
        )
        .all(workflowId, ...(runId ? [runId] : [])) as Row[]
    ).map(stateFromRow);
  const history = (raw: WorkflowStateAddress) => {
    const address = workflowStateAddressSchema.parse(raw);
    return (
      db
        .prepare(
          `SELECT record_json FROM workflow_state_history WHERE ${stateWhere} ORDER BY revision`,
        )
        .all(...addressValues(address)) as Row[]
    ).map((row) => unpack<WorkflowStateHistoryRecord>(row.record_json));
  };
  const eventFromRow = (row: Row): WorkflowPrimitiveReceipt => ({
    sequence: Number(row.sequence),
    workflowId: String(row.workflow_id),
    key: String(row.entity_key),
    eventId: String(row.event_id),
    type: String(row.event_type),
    payload: unpack(row.payload_json),
    acceptedAt: String(row.accepted_at),
    ...(row.run_id ? { runId: String(row.run_id) } : {}),
    ...(row.consumed_at ? { consumedAt: String(row.consumed_at) } : {}),
    ...(row.diagnostic ? { diagnostic: String(row.diagnostic) } : {}),
  });
  const inbox = (runId: string) =>
    (
      db
        .prepare(
          "SELECT * FROM workflow_primitive_events WHERE run_id = ? AND consumed_at IS NULL ORDER BY sequence",
        )
        .all(runId) as Row[]
    ).map(eventFromRow);
  const approval = (runId: string) => {
    const row = db
      .prepare("SELECT record_json FROM workflow_primitive_approvals WHERE run_id = ?")
      .get(runId) as Row | undefined;
    return row ? unpack<WorkflowPrimitiveApproval>(row.record_json) : undefined;
  };
  const saveApproval = (value: WorkflowPrimitiveApproval) => {
    value.createdAt ??= approval(value.runId)?.createdAt ?? now();
    value.updatedAt = now();
    db.prepare(
      `INSERT INTO workflow_primitive_approvals(id,run_id,revision,status,record_json) VALUES(?,?,?,?,?)
      ON CONFLICT(run_id) DO UPDATE SET revision=excluded.revision,status=excluded.status,record_json=excluded.record_json`,
    ).run(value.id, value.runId, value.revision, value.status, pack(value));
    db.prepare("INSERT INTO workflow_primitive_approval_history VALUES(?,?,?)").run(
      value.id,
      value.revision,
      pack(value),
    );
  };
  const refreshApproval = (runId: string) => {
    const current = approval(runId);
    if (current?.status === "open")
      saveApproval({ ...current, revision: current.revision + 1, status: "refreshing" });
  };
  const reserveInstance = (workflowId: string, key: string, version: number) => {
    const runId = newId();
    db.prepare(
      "INSERT INTO workflow_primitive_instances(run_id,workflow_id,workflow_version,entity_key,phase,created_at) VALUES(?,?,?,?,'planning',?)",
    ).run(runId, workflowId, version, key, now());
    return requireInstance(runId);
  };
  const deliverInside = (
    raw: WorkflowPrimitiveEvent,
    internal = false,
  ): WorkflowPrimitiveReceipt => {
    const event = workflowPrimitiveEventSchema.parse(raw);
    if (!internal) {
      try {
        event.key = workflowPrimitiveEntityKey(
          definition(event.workflowId).declarations,
          event.payload,
          event.key,
        );
      } catch (error) {
        throw new WorkflowPrimitiveError("invalid", String(error));
      }
    }
    const payload = primitiveJson(event.payload);
    const factDigest = primitiveDigest(event);
    const prior = db
      .prepare(
        "SELECT * FROM workflow_primitive_events WHERE workflow_id=? AND entity_key=? AND event_id=?",
      )
      .get(event.workflowId, event.key, event.eventId) as Row | undefined;
    if (prior) {
      if (prior.digest !== factDigest)
        throw new WorkflowPrimitiveError(
          "conflict",
          "Event identity already names different data.",
        );
      return eventFromRow(prior);
    }
    const row = db
      .prepare(
        "SELECT * FROM workflow_primitive_instances WHERE workflow_id=? AND entity_key=? AND phase NOT IN ('succeeded','closed')",
      )
      .get(event.workflowId, event.key) as Row | undefined;
    let active = row ? instanceFromRow(row) : undefined;
    const selected = definition(event.workflowId, active?.workflowVersion);
    const contract = selected.declarations.events.find((item) => item.type === event.type);
    let diagnostic: string | undefined;
    if (!internal) {
      const currentContract = definition(event.workflowId).declarations.events.find(
        (item) => item.type === event.type,
      );
      const errors = contract
        ? validateWorkflowJsonValue(contract.schema, event.payload, "event.payload")
        : [`Undeclared event type ${event.type}.`];
      if (errors.length) {
        if (
          !active ||
          !currentContract ||
          validateWorkflowJsonValue(currentContract.schema, event.payload, "event.payload").length
        )
          throw new WorkflowPrimitiveError(
            "invalid",
            errors.map((issue) => (typeof issue === "string" ? issue : issue.message)).join(" "),
          );
        diagnostic = `Event retained: incompatible with pinned workflow version ${selected.version}. Migrate or explicitly reconcile this instance. ${errors.map((issue) => (typeof issue === "string" ? issue : issue.message)).join(" ")}`;
      }
    }
    const count = db
      .prepare(
        "SELECT COUNT(*) AS n FROM workflow_primitive_events WHERE workflow_id=? AND entity_key=? AND consumed_at IS NULL",
      )
      .get(event.workflowId, event.key) as { n: number };
    if (count.n >= selected.declarations.admission.maxPendingEvents)
      throw new WorkflowPrimitiveError("queue_full", "Workflow inbox is full.");
    active ??= reserveInstance(event.workflowId, event.key, selected.version);
    const runId = active.phase === "planning" ? active.runId : null;
    db.prepare(
      "INSERT INTO workflow_primitive_events(workflow_id,entity_key,event_id,event_type,payload_json,digest,run_id,accepted_at,diagnostic) VALUES(?,?,?,?,?,?,?,?,?)",
    ).run(
      event.workflowId,
      event.key,
      event.eventId,
      event.type,
      payload,
      factDigest,
      runId,
      now(),
      runId ? (diagnostic ?? null) : null,
    );
    if (runId) refreshApproval(runId);
    return eventFromRow(
      db
        .prepare(
          "SELECT * FROM workflow_primitive_events WHERE workflow_id=? AND entity_key=? AND event_id=?",
        )
        .get(event.workflowId, event.key, event.eventId) as Row,
    );
  };
  const assertHandler = (runId: string, fence: string) => {
    const instance = requireInstance(runId);
    if (
      instance.phase !== "planning" ||
      instance.handlerFence !== fence ||
      !instance.handlerLeaseUntil ||
      instance.handlerLeaseUntil <= now()
    )
      throw new WorkflowPrimitiveError("lease_lost", "Handler lease is unavailable or expired.");
    return instance;
  };
  const commitInside = (
    input: WorkflowStateCommit,
    actor: WorkflowActor,
    executionId?: string,
    originHandler?: WorkflowPrimitiveInstance,
  ): WorkflowStateCommitResult => {
    actorCheck(actor);
    const identity = { input, actor, ...(executionId ? { executionId } : {}) };
    const requestDigest = primitiveDigest(identity);
    const existing = db
      .prepare("SELECT * FROM workflow_state_commits WHERE workflow_id=? AND idempotency_key=?")
      .get(input.workflowId, input.idempotencyKey) as Row | undefined;
    if (existing) {
      if (existing.request_digest !== requestDigest)
        throw new WorkflowPrimitiveError(
          "conflict",
          "Commit key already names different data or actor.",
        );
      return unpack<WorkflowStateCommitResult>(existing.result_json);
    }
    definition(input.workflowId);
    const handler = input.acknowledge
      ? assertHandler(input.acknowledge.runId, input.acknowledge.fence)
      : originHandler;
    if (
      handler &&
      input.acknowledge &&
      (handler.workflowId !== input.workflowId ||
        handler.handlerThroughSequence !== input.acknowledge.throughSequence)
    )
      throw new WorkflowPrimitiveError(
        "invalid",
        "Acknowledgement must name the complete reserved handler batch.",
      );
    const seen = new Set<string>();
    const records: WorkflowStateRecord[] = [];
    const commitId = newId();
    for (const write of input.writes) {
      const address = write.address;
      if (address.workflowId !== input.workflowId)
        throw new WorkflowPrimitiveError("invalid", "Cross-workflow state writes are forbidden.");
      const key = pack(addressValues(address));
      if (seen.has(key))
        throw new WorkflowPrimitiveError("invalid", "A commit may write each record once.");
      seen.add(key);
      if (address.runId) {
        const owner =
          getInstance(address.runId)?.workflowId ??
          (
            db
              .prepare("SELECT workflow_id FROM workflow_execution_runs WHERE id=?")
              .get(address.runId) as { workflow_id: string } | undefined
          )?.workflow_id;
        if (owner !== input.workflowId)
          throw new WorkflowPrimitiveError(
            "invalid",
            "Run state belongs to another workflow or its run history is unavailable.",
          );
      }
      const namespace = db
        .prepare(
          "SELECT schema_json FROM workflow_state_namespaces WHERE workflow_id=? AND scope=? AND namespace=?",
        )
        .get(input.workflowId, address.scope, address.namespace) as Row | undefined;
      if (!namespace) throw new WorkflowPrimitiveError("invalid", "Undeclared state namespace.");
      const valueJson = primitiveJson(write.value);
      const errors = validateWorkflowJsonValue(unpack(namespace.schema_json), write.value, "state");
      if (errors.length)
        throw new WorkflowPrimitiveError(
          "invalid",
          errors.map((issue) => (typeof issue === "string" ? issue : issue.message)).join(" "),
        );
      const prior = readState(address);
      if ((prior?.revision ?? 0) !== write.expectedRevision)
        throw new WorkflowPrimitiveError(
          "conflict",
          "State revision changed; read it again before committing.",
        );
      const record: WorkflowStateRecord = {
        ...address,
        revision: write.expectedRevision + 1,
        value: write.value,
        digest: primitiveDigest(write.value),
        updatedAt: now(),
      };
      db.prepare(
        `INSERT INTO workflow_state_records VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(workflow_id,scope,run_id,namespace,entity_key)
        DO UPDATE SET revision=excluded.revision,value_json=excluded.value_json,digest=excluded.digest,updated_at=excluded.updated_at`,
      ).run(...addressValues(address), record.revision, valueJson, record.digest, record.updatedAt);
      const historyRecord: WorkflowStateHistoryRecord = {
        ...record,
        actor,
        commitId,
        ...(executionId ? { executionId } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
      };
      db.prepare("INSERT INTO workflow_state_history VALUES(?,?,?,?,?,?,?)").run(
        ...addressValues(address),
        record.revision,
        pack(historyRecord),
      );
      records.push(record);
      for (const row of db
        .prepare(
          "SELECT record_json FROM workflow_primitive_approvals WHERE status IN ('open','refreshing')",
        )
        .all() as Row[]) {
        const current = unpack<WorkflowPrimitiveApproval>(row.record_json);
        if (current.snapshot.states.some((item) => pack(addressValues(item.address)) === key)) {
          refreshApproval(current.runId);
          const target = requireInstance(current.runId);
          if (handler?.runId !== target.runId)
            deliverInside(
              {
                workflowId: target.workflowId,
                key: target.key,
                eventId: `state:${commitId}:${createHash("sha256").update(key).digest("hex")}`,
                type: "workflow.state.changed",
                payload: { address, revision: record.revision },
              },
              true,
            );
        }
      }
    }
    const events = input.emit.map((event) => {
      if (event.workflowId !== input.workflowId)
        throw new WorkflowPrimitiveError("invalid", "Cross-workflow events are forbidden.");
      return deliverInside(event);
    });
    if (input.acknowledge) {
      db.prepare(
        "UPDATE workflow_primitive_events SET consumed_at=? WHERE run_id=? AND sequence<=? AND consumed_at IS NULL",
      ).run(now(), input.acknowledge.runId, input.acknowledge.throughSequence);
      db.prepare(
        "UPDATE workflow_primitive_instances SET processed_sequence=?,handler_fence=NULL,handler_lease_until=NULL,handler_through_sequence=NULL WHERE run_id=?",
      ).run(input.acknowledge.throughSequence, input.acknowledge.runId);
      db.prepare(
        "UPDATE workflow_primitive_handler_attempts SET status='committed',result_json=?,completed_at=? WHERE run_id=? AND fence=?",
      ).run(pack({ commitId }), now(), input.acknowledge.runId, input.acknowledge.fence);
    }
    const result = { commitId, records, events };
    db.prepare("INSERT INTO workflow_state_commits VALUES(?,?,?,?)").run(
      input.workflowId,
      input.idempotencyKey,
      requestDigest,
      pack(result),
    );
    return result;
  };
  const install = (
    workflowId: string,
    version: number,
    raw: WorkflowPrimitiveDeclarations,
    activate = false,
    onInstalled?: () => void,
  ) =>
    transaction(() => {
      if (!workflowId.trim() || !Number.isSafeInteger(version) || version < 1)
        throw new WorkflowPrimitiveError("invalid", "Invalid workflow identity.");
      const declarations = workflowPrimitiveDeclarationsSchema.parse(raw);
      const digest = primitiveDigest(declarations);
      if (activate) {
        const current = db
          .prepare(
            "SELECT declarations_json FROM workflow_primitive_definitions WHERE workflow_id=? AND active=1",
          )
          .get(workflowId) as Row | undefined;
        if (
          current &&
          primitiveDigest(
            unpack<WorkflowPrimitiveDeclarations>(current.declarations_json).admission
              .entityKey ?? { kind: "supplied" },
          ) !== primitiveDigest(declarations.admission.entityKey ?? { kind: "supplied" }) &&
          db
            .prepare(
              "SELECT 1 FROM workflow_primitive_instances WHERE workflow_id=? AND phase NOT IN ('succeeded','closed') LIMIT 1",
            )
            .get(workflowId)
        )
          throw new WorkflowPrimitiveError(
            "conflict",
            "Entity key identity cannot change while instances or backlog are active. Reconcile them before activating a new key contract.",
          );
      }
      const prior = db
        .prepare(
          "SELECT digest FROM workflow_primitive_definitions WHERE workflow_id=? AND version=?",
        )
        .get(workflowId, version) as Row | undefined;
      if (prior && prior.digest !== digest)
        throw new WorkflowPrimitiveError("conflict", "Installed workflow versions are immutable.");
      const names = new Set<string>();
      for (const namespace of declarations.state) {
        const key = pack([namespace.scope, namespace.namespace]);
        if (names.has(key))
          throw new WorkflowPrimitiveError("invalid", "Duplicate state namespace.");
        names.add(key);
        const issues = validateWorkflowJsonSchemaDefinition(namespace.schema, "state.schema");
        if (issues.length)
          throw new WorkflowPrimitiveError("invalid", issues.map((item) => item.message).join(" "));
        const schemaJson = primitiveJson(namespace.schema);
        const existing = db
          .prepare(
            "SELECT schema_json FROM workflow_state_namespaces WHERE workflow_id=? AND scope=? AND namespace=?",
          )
          .get(workflowId, namespace.scope, namespace.namespace) as Row | undefined;
        if (existing && existing.schema_json !== schemaJson)
          throw new WorkflowPrimitiveError(
            "conflict",
            "State schema changed. Use a new namespace and an explicit migration.",
          );
        db.prepare("INSERT OR IGNORE INTO workflow_state_namespaces VALUES(?,?,?,?)").run(
          workflowId,
          namespace.scope,
          namespace.namespace,
          schemaJson,
        );
      }
      const eventNames = new Set<string>();
      for (const event of declarations.events) {
        if (event.type.startsWith("workflow.") || eventNames.has(event.type))
          throw new WorkflowPrimitiveError(
            "invalid",
            "Event names must be unique and cannot use the workflow. prefix.",
          );
        eventNames.add(event.type);
        const issues = validateWorkflowJsonSchemaDefinition(event.schema, "event.schema");
        if (issues.length)
          throw new WorkflowPrimitiveError("invalid", issues.map((item) => item.message).join(" "));
      }
      if (activate)
        db.prepare("UPDATE workflow_primitive_definitions SET active=0 WHERE workflow_id=?").run(
          workflowId,
        );
      db.prepare(
        "INSERT INTO workflow_primitive_definitions VALUES(?,?,?,?,?) ON CONFLICT(workflow_id,version) DO UPDATE SET active=MAX(active,excluded.active)",
      ).run(workflowId, version, digest, pack(declarations), Number(activate));
      if (activate) {
        db.prepare("UPDATE workflow_primitive_schedules SET enabled=0 WHERE workflow_id=?").run(
          workflowId,
        );
        const scheduleIds = new Set<string>();
        for (const schedule of declarations.schedules) {
          if (scheduleIds.has(schedule.id))
            throw new WorkflowPrimitiveError("invalid", "Schedule ids must be unique.");
          scheduleIds.add(schedule.id);
          if (schedule.action.kind === "event" && schedule.action.event.workflowId !== workflowId)
            throw new WorkflowPrimitiveError(
              "invalid",
              "A schedule cannot target another workflow.",
            );
          const priorSchedule = db
            .prepare("SELECT * FROM workflow_primitive_schedules WHERE workflow_id=? AND id=?")
            .get(workflowId, schedule.id) as Row | undefined;
          if (priorSchedule?.fence && priorSchedule.definition_json !== pack(schedule))
            throw new WorkflowPrimitiveError(
              "conflict",
              "A schedule is executing; finish or reconcile it before replacing its definition.",
            );
          const nextAt =
            schedule.timing.kind === "once"
              ? schedule.timing.at
              : new Date(
                  Math.max(Date.parse(schedule.timing.firstAt), Date.parse(now())),
                ).toISOString();
          db.prepare(
            `INSERT INTO workflow_primitive_schedules(workflow_id,id,definition_json,enabled,next_at,enabled_at) VALUES(?,?,?,1,?,?)
          ON CONFLICT(workflow_id,id) DO UPDATE SET enabled=CASE
            WHEN fence IS NOT NULL THEN 0
            WHEN definition_json=excluded.definition_json AND json_extract(definition_json,'$.timing.kind')='once' AND attempt>0 THEN 0
            ELSE 1 END,definition_json=excluded.definition_json,
          next_at=CASE WHEN definition_json=excluded.definition_json THEN next_at ELSE excluded.next_at END`,
          ).run(workflowId, schedule.id, pack(schedule), nextAt, now());
        }
      }
      onInstalled?.();
      return { workflowId, version, digest };
    });
  const claimHandler = (runId: string, leaseMs = 60_000, batchSize = 100) =>
    transaction(() => {
      if (
        !Number.isSafeInteger(leaseMs) ||
        leaseMs < 1000 ||
        leaseMs > 3_600_000 ||
        !Number.isSafeInteger(batchSize) ||
        batchSize < 1 ||
        batchSize > 1000
      )
        throw new WorkflowPrimitiveError("invalid", "Invalid handler bounds.");
      const instance = requireInstance(runId);
      if (instance.phase !== "planning" || instance.handlerFence) return undefined;
      const events = inbox(runId).slice(0, batchSize);
      if (!events.length) return undefined;
      if (events.some((event) => event.diagnostic))
        throw new WorkflowPrimitiveError(
          "conflict",
          "The inbox contains incompatible events. Inspect their diagnostics before resuming.",
        );
      const fence = newId();
      const throughSequence = events.at(-1)!.sequence;
      db.prepare(
        "UPDATE workflow_primitive_instances SET handler_fence=?,handler_lease_until=?,handler_through_sequence=? WHERE run_id=?",
      ).run(fence, new Date(Date.parse(now()) + leaseMs).toISOString(), throughSequence, runId);
      db.prepare(
        "INSERT INTO workflow_primitive_handler_attempts(run_id,fence,through_sequence,status,started_at) VALUES(?,?,?,'reserved',?)",
      ).run(runId, fence, throughSequence, now());
      return { fence, throughSequence, events };
    });
  const publishArtifactInside = (
    input: Omit<WorkflowArtifactRevision, "revision" | "createdAt"> & { expectedRevision: number },
  ) => {
    const instance = requireInstance(input.runId);
    if (instance.phase !== "planning")
      throw new WorkflowPrimitiveError("conflict", "Approved artifacts cannot change.");
    if (
      !input.name.trim() ||
      !/^sha256:[a-f0-9]{64}$/.test(input.digest) ||
      !/^[a-f0-9]{64}$/.test(input.blobDigest) ||
      input.digest !== `sha256:${input.blobDigest}`
    )
      throw new WorkflowPrimitiveError("invalid", "Invalid artifact identity or content digest.");
    const last = db
      .prepare(
        "SELECT MAX(revision) AS revision FROM workflow_primitive_artifacts WHERE run_id=? AND name=?",
      )
      .get(input.runId, input.name) as Row;
    if (Number(last.revision ?? 0) !== input.expectedRevision)
      throw new WorkflowPrimitiveError("conflict", "Artifact revision changed.");
    const { expectedRevision, ...record } = input;
    const value: WorkflowArtifactRevision = {
      ...record,
      revision: expectedRevision + 1,
      createdAt: now(),
    };
    db.prepare("INSERT INTO workflow_primitive_artifacts VALUES(?,?,?,?)").run(
      value.runId,
      value.name,
      value.revision,
      pack(value),
    );
    refreshApproval(input.runId);
    return value;
  };
  const validateSnapshot = (runId: string, snapshot: WorkflowApprovalSnapshot) => {
    primitiveJson(snapshot);
    const instance = requireInstance(runId);
    if (
      instance.phase !== "planning" ||
      instance.handlerFence ||
      inbox(runId).length ||
      snapshot.throughSequence !== instance.processedSequence
    )
      throw new WorkflowPrimitiveError("stale_approval", "The plan is still refreshing.");
    for (const state of snapshot.states) {
      if (
        state.address.workflowId !== instance.workflowId ||
        (state.address.runId && state.address.runId !== runId) ||
        readState(state.address)?.revision !== state.revision
      )
        throw new WorkflowPrimitiveError("stale_approval", "A plan input has changed.");
    }
    for (const artifact of snapshot.artifacts) {
      const row = db
        .prepare(
          "SELECT record_json FROM workflow_primitive_artifacts WHERE run_id=? AND name=? ORDER BY revision DESC LIMIT 1",
        )
        .get(runId, artifact.name) as Row | undefined;
      const value = row ? unpack<WorkflowArtifactRevision>(row.record_json) : undefined;
      if (!value || value.revision !== artifact.revision || value.digest !== artifact.digest)
        throw new WorkflowPrimitiveError("stale_approval", "A plan artifact has changed.");
    }
  };
  const publishApprovalInside = (
    runId: string,
    question: string,
    snapshot: WorkflowApprovalSnapshot,
  ) => {
    validateSnapshot(runId, snapshot);
    if (!question.trim())
      throw new WorkflowPrimitiveError("invalid", "Approval question is required.");
    const prior = approval(runId);
    const value: WorkflowPrimitiveApproval = {
      id: prior?.id ?? newId(),
      runId,
      revision: (prior?.revision ?? 0) + 1,
      status: "open",
      question,
      snapshot,
      snapshotDigest: primitiveDigest(snapshot),
    };
    saveApproval(value);
    return value;
  };
  const approve = (
    runId: string,
    expectedRevision: number,
    snapshotDigest: string,
    actor: WorkflowActor,
  ) =>
    transaction(() => {
      actorCheck(actor);
      if (actor.kind !== "human")
        throw new WorkflowPrimitiveError("invalid", "Only a human may approve execution.");
      const current = approval(runId);
      if (
        !current ||
        current.status !== "open" ||
        current.revision !== expectedRevision ||
        current.snapshotDigest !== snapshotDigest
      )
        throw new WorkflowPrimitiveError(
          "stale_approval",
          "Approval changed; reload the current plan.",
        );
      validateSnapshot(runId, current.snapshot);
      saveApproval({
        ...current,
        status: "approved",
        revision: current.revision + 1,
        decidedBy: actor,
      });
      audit(requireInstance(runId).workflowId, runId, "approval.accepted", actor, {
        expectedRevision,
        snapshotDigest,
      });
      db.prepare(
        "UPDATE workflow_primitive_instances SET phase='executing',snapshot_json=? WHERE run_id=?",
      ).run(pack(current.snapshot), runId);
      return requireInstance(runId);
    });
  const advanceBacklog = (current: WorkflowPrimitiveInstance) => {
    const queued = db
      .prepare(
        "SELECT sequence FROM workflow_primitive_events WHERE workflow_id=? AND entity_key=? AND run_id IS NULL LIMIT 1",
      )
      .get(current.workflowId, current.key);
    if (queued) {
      const selected = definition(current.workflowId);
      const next = reserveInstance(current.workflowId, current.key, selected.version);
      db.prepare(
        "UPDATE workflow_primitive_events SET run_id=? WHERE workflow_id=? AND entity_key=? AND run_id IS NULL",
      ).run(next.runId, current.workflowId, current.key);
      for (const event of inbox(next.runId)) {
        const contract = selected.declarations.events.find((item) => item.type === event.type);
        const errors = contract
          ? validateWorkflowJsonValue(contract.schema, event.payload, "event.payload")
          : [`Event type ${event.type} is undeclared.`];
        if (errors.length)
          db.prepare("UPDATE workflow_primitive_events SET diagnostic=? WHERE sequence=?").run(
            `Event retained: incompatible with workflow version ${selected.version}. ${errors.map((issue) => (typeof issue === "string" ? issue : issue.message)).join(" ")}`,
            event.sequence,
          );
      }
    }
  };
  const finish = (
    runId: string,
    outcome: "succeeded" | "failed" | "cancelled",
    diagnostic?: string,
  ) =>
    transaction(() => {
      const current = requireInstance(runId);
      if (current.phase === "succeeded" || current.phase === "closed") return current;
      if (outcome === "succeeded" && current.phase !== "executing")
        throw new WorkflowPrimitiveError("conflict", "Only an approved execution can succeed.");
      db.prepare("UPDATE workflow_primitive_instances SET phase=?,diagnostic=? WHERE run_id=?").run(
        outcome === "succeeded" ? "succeeded" : "paused",
        outcome === "succeeded"
          ? null
          : (diagnostic ??
              `Execution ${outcome}. Reconcile the root or handler execution, then explicitly resume this entity. Queued events are retained.`),
        runId,
      );
      if (outcome === "succeeded") advanceBacklog(current);
      return requireInstance(runId);
    });
  const dueSchedule = (ownerId?: string) =>
    db
      .prepare(
        "SELECT * FROM workflow_primitive_schedules schedule WHERE enabled=1 AND fence IS NULL AND next_at<=? AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM workflow_primitive_deployments deployment WHERE deployment.workflow_id=schedule.workflow_id) OR EXISTS (SELECT 1 FROM workflow_primitive_deployments deployment JOIN workflow_primitive_definitions definition ON definition.workflow_id=deployment.workflow_id AND definition.version=deployment.version AND definition.active=1 WHERE deployment.workflow_id=schedule.workflow_id AND deployment.enabled=1 AND deployment.owner_id=?)) ORDER BY next_at,workflow_id,id LIMIT 1",
      )
      .get(now(), ownerId ?? null, ownerId ?? null) as Row | undefined;
  return {
    install,
    definition,
    readState,
    listState,
    history,
    getInstance,
    listInstances,
    inbox,
    backlog: (workflowId: string, key: string) =>
      (
        db
          .prepare(
            "SELECT * FROM workflow_primitive_events WHERE workflow_id=? AND entity_key=? AND run_id IS NULL AND consumed_at IS NULL ORDER BY sequence",
          )
          .all(workflowId, key) as Row[]
      ).map(eventFromRow),
    ingressReceipt: (id: string) => {
      const row = db
        .prepare("SELECT * FROM workflow_primitive_events WHERE ingress_id=?")
        .get(id) as Row | undefined;
      return row ? eventFromRow(row) : undefined;
    },
    deliverIngress: (id: string, event: WorkflowPrimitiveEvent) =>
      transaction(() => {
        const previous = db
          .prepare("SELECT * FROM workflow_primitive_events WHERE ingress_id=?")
          .get(id) as Row | undefined;
        const receipt = deliverInside(event);
        if (previous && Number(previous.sequence) !== receipt.sequence)
          throw new WorkflowPrimitiveError(
            "conflict",
            "Ingress identity already names a different event.",
          );
        const row = db
          .prepare("SELECT ingress_id FROM workflow_primitive_events WHERE sequence=?")
          .get(receipt.sequence) as Row;
        if (row.ingress_id && row.ingress_id !== id)
          throw new WorkflowPrimitiveError(
            "conflict",
            "Event already belongs to another ingress receipt.",
          );
        db.prepare("UPDATE workflow_primitive_events SET ingress_id=? WHERE sequence=?").run(
          id,
          receipt.sequence,
        );
        return receipt;
      }),
    approval,
    claimHandler,
    listArtifacts: (runId: string) =>
      (
        db
          .prepare(
            "SELECT record_json FROM workflow_primitive_artifacts WHERE run_id=? ORDER BY name,revision",
          )
          .all(runId) as Row[]
      ).map((row) => unpack<WorkflowArtifactRevision>(row.record_json)),
    listHandlerAttempts: (runId: string) =>
      db
        .prepare(
          "SELECT * FROM workflow_primitive_handler_attempts WHERE run_id=? ORDER BY started_at",
        )
        .all(runId) as Array<{
        fence: string;
        status: string;
        execution_ids_json: string;
        started_at: string;
        result_json: string | null;
      }>,
    attachHandlerExecution: (runId: string, fence: string, executionId: string) =>
      transaction(() => {
        assertHandler(runId, fence);
        const row = db
          .prepare(
            "SELECT execution_ids_json FROM workflow_primitive_handler_attempts WHERE run_id=? AND fence=?",
          )
          .get(runId, fence) as Row;
        const ids = unpack<string[]>(row.execution_ids_json);
        if (!ids.includes(executionId))
          db.prepare(
            "UPDATE workflow_primitive_handler_attempts SET status='running',execution_ids_json=? WHERE run_id=? AND fence=?",
          ).run(pack([...ids, executionId]), runId, fence);
      }),
    deliver: (event: WorkflowPrimitiveEvent) => transaction(() => deliverInside(event)),
    commit: (input: WorkflowStateCommit, actor: WorkflowActor, executionId?: string) =>
      transaction(() => commitInside(workflowStateCommitSchema.parse(input), actor, executionId)),
    commitForHandler: (
      runId: string,
      fence: string,
      input: WorkflowStateCommit,
      actor: WorkflowActor,
      executionId: string,
    ) =>
      transaction(() => {
        const instance = assertHandler(runId, fence);
        if (input.acknowledge || input.workflowId !== instance.workflowId)
          throw new WorkflowPrimitiveError(
            "invalid",
            "The handler coordinator owns event acknowledgements.",
          );
        return commitInside(workflowStateCommitSchema.parse(input), actor, executionId, instance);
      }),
    publishArtifact: (input: Parameters<typeof publishArtifactInside>[0]) =>
      transaction(() => publishArtifactInside(input)),
    publishApproval: (runId: string, question: string, snapshot: WorkflowApprovalSnapshot) =>
      transaction(() => publishApprovalInside(runId, question, snapshot)),
    stageHandlerApproval: (
      runId: string,
      fence: string,
      candidate: {
        question: string;
        inputs: Record<string, unknown>;
        states: WorkflowApprovalSnapshot["states"];
      },
    ) =>
      transaction(() => {
        const instance = assertHandler(runId, fence);
        primitiveJson(candidate);
        const prior = approval(runId);
        const snapshot = {
          inputs: candidate.inputs,
          states: candidate.states,
          artifacts: [],
          throughSequence: instance.handlerThroughSequence!,
        };
        const item: WorkflowPrimitiveApproval = {
          id: prior?.id ?? newId(),
          runId,
          revision: (prior?.revision ?? 0) + 1,
          status: "refreshing",
          question: candidate.question,
          snapshot,
          snapshotDigest: primitiveDigest(snapshot),
        };
        db.prepare(
          "UPDATE workflow_primitive_handler_attempts SET result_json=? WHERE run_id=? AND fence=? AND status IN ('running','reserved')",
        ).run(pack({ stagedApproval: candidate }), runId, fence);
        saveApproval(item);
        return item;
      }),
    approve,
    finish,
    completeHandler: (
      input: {
        runId: string;
        fence: string;
        executionId: string;
        writes: WorkflowStateCommit["writes"];
        emit: WorkflowStateCommit["emit"];
        artifacts: Array<Parameters<typeof publishArtifactInside>[0]>;
        approval?: {
          question: string;
          inputs: Record<string, unknown>;
          states: WorkflowApprovalSnapshot["states"];
        };
        continueWith?: Record<string, unknown>;
      },
      actor: WorkflowActor,
    ) =>
      transaction(() => {
        const requestDigest = primitiveDigest({ input, actor });
        const row = db
          .prepare("SELECT * FROM workflow_primitive_handler_attempts WHERE run_id=? AND fence=?")
          .get(input.runId, input.fence) as Row | undefined;
        if (!row) throw new WorkflowPrimitiveError("unknown", "Handler reservation not found.");
        if (row.status === "committed") {
          const prior = unpack<{ requestDigest?: string; result?: WorkflowStateCommitResult }>(
            row.result_json,
          );
          if (prior.requestDigest !== requestDigest || !prior.result)
            throw new WorkflowPrimitiveError(
              "conflict",
              "Handler completion already names another result.",
            );
          return prior.result;
        }
        const instance = assertHandler(input.runId, input.fence);
        const staged = row.result_json
          ? unpack<{ stagedApproval?: typeof input.approval }>(row.result_json).stagedApproval
          : undefined;
        const requestedApproval = input.approval ?? staged;
        for (const artifact of input.artifacts) {
          if (artifact.runId !== input.runId)
            throw new WorkflowPrimitiveError("invalid", "Handler artifact belongs to another run.");
          publishArtifactInside(artifact);
        }
        const result = commitInside(
          workflowStateCommitSchema.parse({
            workflowId: instance.workflowId,
            idempotencyKey: `handler:${input.fence}`,
            writes: input.writes,
            emit: input.emit,
            acknowledge: {
              runId: input.runId,
              fence: input.fence,
              throughSequence: instance.handlerThroughSequence,
            },
          }),
          actor,
          input.executionId,
        );
        if (requestedApproval) {
          const latest = db
            .prepare(
              "SELECT record_json FROM workflow_primitive_artifacts WHERE run_id=? AND (name,revision) IN (SELECT name,MAX(revision) FROM workflow_primitive_artifacts WHERE run_id=? GROUP BY name)",
            )
            .all(input.runId, input.runId) as Row[];
          const artifacts = latest.map((record) => {
            const value = unpack<WorkflowArtifactRevision>(record.record_json);
            return { name: value.name, revision: value.revision, digest: value.digest };
          });
          const snapshot = {
            inputs: requestedApproval.inputs,
            states: requestedApproval.states,
            artifacts,
            throughSequence: instance.handlerThroughSequence!,
          };
          if (!inbox(input.runId).length)
            publishApprovalInside(input.runId, requestedApproval.question, snapshot);
          else {
            const prior = approval(input.runId);
            saveApproval({
              id: prior?.id ?? newId(),
              runId: input.runId,
              revision: (prior?.revision ?? 0) + 1,
              status: "refreshing",
              question: requestedApproval.question,
              snapshot,
              snapshotDigest: primitiveDigest(snapshot),
            });
          }
        }
        if (input.continueWith && !inbox(input.runId).length) {
          if (requestedApproval)
            throw new WorkflowPrimitiveError(
              "invalid",
              "A handler cannot request approval and complete its loop simultaneously.",
            );
          db.prepare(
            "UPDATE workflow_primitive_instances SET phase='executing',snapshot_json=? WHERE run_id=?",
          ).run(
            pack({
              inputs: input.continueWith,
              states: [],
              artifacts: [],
              throughSequence: instance.handlerThroughSequence,
            }),
            input.runId,
          );
        }
        db.prepare(
          "UPDATE workflow_primitive_handler_attempts SET result_json=? WHERE run_id=? AND fence=?",
        ).run(pack({ requestDigest, result }), input.runId, input.fence);
        return result;
      }),
    listSchedules: (workflowId: string) =>
      db
        .prepare(
          "SELECT schedule.*, attempt.status AS attempt_status, attempt.result_json AS attempt_result_json FROM workflow_primitive_schedules schedule LEFT JOIN workflow_primitive_schedule_attempts attempt ON attempt.workflow_id=schedule.workflow_id AND attempt.schedule_id=schedule.id AND attempt.fence=schedule.fence WHERE schedule.workflow_id=? ORDER BY schedule.id",
        )
        .all(workflowId) as Row[],
    listScheduleAttempts: (workflowId: string, scheduleId: string) =>
      db
        .prepare(
          "SELECT * FROM workflow_primitive_schedule_attempts WHERE workflow_id=? AND schedule_id=? ORDER BY attempt",
        )
        .all(workflowId, scheduleId),
    pendingSchedules: (ownerId?: string) =>
      (
        db
          .prepare(
            `SELECT * FROM workflow_primitive_schedules schedule WHERE fence IS NOT NULL AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM workflow_primitive_deployments deployment WHERE deployment.workflow_id=schedule.workflow_id) OR EXISTS (SELECT 1 FROM workflow_primitive_deployments deployment JOIN workflow_primitive_definitions definition ON definition.workflow_id=deployment.workflow_id AND definition.version=deployment.version AND definition.active=1 WHERE deployment.workflow_id=schedule.workflow_id AND deployment.enabled=1 AND deployment.owner_id=?))`,
          )
          .all(ownerId ?? null, ownerId ?? null) as Row[]
      ).map((row) => ({
        workflowId: String(row.workflow_id),
        schedule: unpack<WorkflowSchedule>(row.definition_json),
        attempt: Number(row.attempt),
        fence: String(row.fence),
        dueAt: String(row.next_at),
        enabledAt: typeof row.enabled_at === "string" ? row.enabled_at : null,
      })),
    renewSchedule: (workflowId: string, id: string, fence: string, leaseMs = 60_000) =>
      transaction(() => {
        if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 3_600_000)
          throw new WorkflowPrimitiveError("invalid", "Invalid schedule lease.");
        const changed = db
          .prepare(
            "UPDATE workflow_primitive_schedules SET lease_until=? WHERE workflow_id=? AND id=? AND fence=? AND lease_until>?",
          )
          .run(new Date(Date.parse(now()) + leaseMs).toISOString(), workflowId, id, fence, now());
        if (!changed.changes)
          throw new WorkflowPrimitiveError("lease_lost", "Schedule lease expired or changed.");
      }),
    recoverSchedule: (
      workflowId: string,
      id: string,
      fence: string,
      actor: WorkflowActor,
      reason: string,
    ) =>
      transaction(() => {
        actorCheck(actor);
        if (actor.kind !== "human" || !reason.trim())
          throw new WorkflowPrimitiveError(
            "invalid",
            "Schedule reconciliation requires a human and a reason.",
          );
        const changed = db
          .prepare(
            "UPDATE workflow_primitive_schedules SET enabled=0,fence=NULL,lease_until=NULL WHERE workflow_id=? AND id=? AND fence=? AND EXISTS (SELECT 1 FROM workflow_primitive_schedule_attempts attempt WHERE attempt.workflow_id=workflow_primitive_schedules.workflow_id AND attempt.schedule_id=workflow_primitive_schedules.id AND attempt.fence=workflow_primitive_schedules.fence AND attempt.status='needs_attention')",
          )
          .run(workflowId, id, fence);
        if (!changed.changes)
          throw new WorkflowPrimitiveError(
            "lease_lost",
            "Schedule claim changed or is still running.",
          );
        audit(workflowId, undefined, "schedule.reconciled", actor, { id, fence, reason });
      }),
    setScheduleEnabled: (workflowId: string, id: string, enabled: boolean, actor: WorkflowActor) =>
      transaction(() => {
        actorCheck(actor);
        if (actor.kind !== "human")
          throw new WorkflowPrimitiveError("invalid", "Schedule changes require a human.");
        if (
          enabled &&
          db
            .prepare(
              "SELECT fence FROM workflow_primitive_schedules WHERE workflow_id=? AND id=? AND fence IS NOT NULL",
            )
            .get(workflowId, id)
        )
          throw new WorkflowPrimitiveError(
            "conflict",
            "Reconcile the pending schedule attempt before resuming.",
          );
        const changed = db
          .prepare("UPDATE workflow_primitive_schedules SET enabled=? WHERE workflow_id=? AND id=?")
          .run(Number(enabled), workflowId, id);
        if (!changed.changes) throw new WorkflowPrimitiveError("unknown", "Schedule not found.");
        audit(workflowId, undefined, "schedule.enabled", actor, { id, enabled });
      }),
    claimSchedule: (leaseMs = 60_000, ownerId?: string) => {
      assertTransactionOwnership();
      if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 3_600_000)
        throw new WorkflowPrimitiveError("invalid", "Invalid schedule lease.");
      // This poll runs every second, including on hosts with no schedules.
      // A WAL read can finish while the database worker is writing; an empty
      // BEGIN IMMEDIATE would wait for that writer on the PTY input thread.
      if (!dueSchedule(ownerId)) return undefined;
      return transaction(() => {
        // The unlocked preflight is only an optimization. Another connection
        // can claim or disable the schedule before we acquire the write lock.
        const row = dueSchedule(ownerId);
        if (!row) return undefined;
        const claim = {
          workflowId: String(row.workflow_id),
          schedule: unpack<WorkflowSchedule>(row.definition_json),
          attempt: Number(row.attempt) + 1,
          fence: newId(),
          dueAt: String(row.next_at),
          enabledAt: typeof row.enabled_at === "string" ? row.enabled_at : null,
        };
        db.prepare(
          "UPDATE workflow_primitive_schedules SET fence=?,lease_until=?,attempt=? WHERE workflow_id=? AND id=?",
        ).run(
          claim.fence,
          new Date(Date.parse(now()) + leaseMs).toISOString(),
          claim.attempt,
          claim.workflowId,
          claim.schedule.id,
        );
        db.prepare(
          "INSERT INTO workflow_primitive_schedule_attempts VALUES(?,?,?,?, 'running', NULL, ?)",
        ).run(claim.workflowId, claim.schedule.id, claim.attempt, claim.fence, now());
        return claim;
      });
    },
    completeSchedule: (
      claim: { workflowId: string; schedule: WorkflowSchedule; attempt: number; fence: string },
      input: WorkflowStateCommit,
      actor: WorkflowActor,
    ) =>
      transaction(() => {
        const row = db
          .prepare("SELECT * FROM workflow_primitive_schedules WHERE workflow_id=? AND id=?")
          .get(claim.workflowId, claim.schedule.id) as Row | undefined;
        const completedScript = db
          .prepare(
            "SELECT id FROM workflow_script_executions WHERE attempt_fence=? AND state='succeeded'",
          )
          .get(claim.fence);
        if (
          !row ||
          row.fence !== claim.fence ||
          Number(row.attempt) !== claim.attempt ||
          (!completedScript && String(row.lease_until) <= now()) ||
          row.definition_json !== pack(claim.schedule)
        )
          throw new WorkflowPrimitiveError("lease_lost", "Schedule claim expired or changed.");
        if (input.workflowId !== claim.workflowId)
          throw new WorkflowPrimitiveError(
            "invalid",
            "Schedule commit belongs to another workflow.",
          );
        const result = commitInside(workflowStateCommitSchema.parse(input), actor, claim.fence);
        const once = claim.schedule.timing.kind === "once";
        const nextAt = once
          ? String(row.next_at)
          : new Date(
              Date.parse(now()) +
                (claim.schedule.timing.kind === "interval" ? claim.schedule.timing.everyMs : 0),
            ).toISOString();
        db.prepare(
          "UPDATE workflow_primitive_schedules SET enabled=?,next_at=?,fence=NULL,lease_until=NULL WHERE workflow_id=? AND id=?",
        ).run(once ? 0 : Number(row.enabled), nextAt, claim.workflowId, claim.schedule.id);
        db.prepare(
          "UPDATE workflow_primitive_schedule_attempts SET status='succeeded',result_json=? WHERE workflow_id=? AND schedule_id=? AND attempt=? AND fence=?",
        ).run(pack(result), claim.workflowId, claim.schedule.id, claim.attempt, claim.fence);
        return result;
      }),
    failSchedule: (
      claim: { workflowId: string; schedule: WorkflowSchedule; attempt: number; fence: string },
      reason: string,
    ) =>
      transaction(() => {
        const changed = db
          .prepare(
            "UPDATE workflow_primitive_schedules SET enabled=0,lease_until=NULL WHERE workflow_id=? AND id=? AND fence=?",
          )
          .run(claim.workflowId, claim.schedule.id, claim.fence);
        if (!changed.changes)
          throw new WorkflowPrimitiveError("lease_lost", "Schedule claim changed.");
        db.prepare(
          "UPDATE workflow_primitive_schedule_attempts SET status='needs_attention',result_json=? WHERE workflow_id=? AND schedule_id=? AND attempt=? AND fence=?",
        ).run(
          pack({ error: reason }),
          claim.workflowId,
          claim.schedule.id,
          claim.attempt,
          claim.fence,
        );
      }),
    renewHandler: (runId: string, fence: string, leaseMs = 60_000) =>
      transaction(() => {
        assertHandler(runId, fence);
        if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 3_600_000)
          throw new WorkflowPrimitiveError("invalid", "Invalid handler lease.");
        db.prepare(
          "UPDATE workflow_primitive_instances SET handler_lease_until=? WHERE run_id=?",
        ).run(new Date(Date.parse(now()) + leaseMs).toISOString(), runId);
      }),
    /** Reattach the same reserved execution after restart; never replace its fence or retry it. */
    reattachHandler: (runId: string, fence: string, executionId: string) =>
      transaction(() => {
        const instance = requireInstance(runId);
        const reservation = db
          .prepare(
            "SELECT status,execution_ids_json FROM workflow_primitive_handler_attempts WHERE run_id=? AND fence=?",
          )
          .get(runId, fence) as Row | undefined;
        if (
          instance.phase !== "planning" ||
          instance.handlerFence !== fence ||
          !reservation ||
          !["reserved", "running", "needs_attention"].includes(String(reservation.status))
        )
          throw new WorkflowPrimitiveError("lease_lost", "Handler reservation changed.");
        const executions = unpack<string[]>(reservation.execution_ids_json);
        if (executions.length && !executions.includes(executionId))
          throw new WorkflowPrimitiveError("lease_lost", "Handler execution identity changed.");
        db.prepare(
          "UPDATE workflow_primitive_instances SET handler_lease_until=? WHERE run_id=? AND handler_fence=?",
        ).run(new Date(Date.parse(now()) + 60_000).toISOString(), runId, fence);
      }),
    // Lease expiry does not imply the old agent/process stopped. Recovery must establish that first.
    recoverHandler: (runId: string, fence: string, actor: WorkflowActor) =>
      transaction(() => {
        actorCheck(actor);
        if (actor.kind !== "human")
          throw new WorkflowPrimitiveError("invalid", "Handler recovery requires a human.");
        const current = requireInstance(runId);
        if (current.handlerFence !== fence)
          throw new WorkflowPrimitiveError("lease_lost", "Handler changed.");
        audit(current.workflowId, runId, "handler.reconciled", actor, { fence });
        db.prepare(
          "UPDATE workflow_primitive_handler_attempts SET status='reconciled',completed_at=? WHERE run_id=? AND fence=?",
        ).run(now(), runId, fence);
        db.prepare(
          "UPDATE workflow_primitive_instances SET handler_fence=NULL,handler_lease_until=NULL,handler_through_sequence=NULL WHERE run_id=?",
        ).run(runId);
      }),
    // The coordinator verifies the existing executions before authorizing resumption.
    closeAndResumeBacklog: (runId: string, actor: WorkflowActor, reason: string) =>
      transaction(() => {
        actorCheck(actor);
        const current = requireInstance(runId);
        if (actor.kind !== "human" || !reason.trim())
          throw new WorkflowPrimitiveError(
            "invalid",
            "Closing a failed execution requires a human audit reason.",
          );
        if (current.phase !== "paused")
          throw new WorkflowPrimitiveError("conflict", "Only a paused entity can be closed.");
        audit(current.workflowId, runId, "instance.closed_and_backlog_resumed", actor, {
          reason,
          snapshotDigest: current.snapshot ? primitiveDigest(current.snapshot) : null,
        });
        db.prepare(
          "UPDATE workflow_primitive_instances SET phase='closed',diagnostic=?,handler_lease_until=NULL WHERE run_id=?",
        ).run(`Closed by ${actor.id}: ${reason}`, runId);
        // Processed events and the failed execution's frozen snapshot remain in its history.
        db.prepare(
          "UPDATE workflow_primitive_events SET run_id=NULL WHERE run_id=? AND consumed_at IS NULL",
        ).run(runId);
        const pendingApproval = approval(runId);
        if (pendingApproval && pendingApproval.status !== "approved")
          saveApproval({
            ...pendingApproval,
            status: "refreshing",
            revision: pendingApproval.revision + 1,
          });
        advanceBacklog(current);
        return requireInstance(runId);
      }),
    resume: (
      runId: string,
      actor: WorkflowActor,
      reason = "Explicit resumption after reconciliation",
      executionReconciled = false,
    ) =>
      transaction(() => {
        actorCheck(actor);
        if (actor.kind !== "human")
          throw new WorkflowPrimitiveError("invalid", "Resumption requires a human.");
        const current = requireInstance(runId);
        if (current.phase !== "paused")
          throw new WorkflowPrimitiveError("conflict", "Instance is not paused.");
        if (current.snapshot && !executionReconciled)
          throw new WorkflowPrimitiveError(
            "conflict",
            "Reconcile the approved execution before resuming.",
          );
        audit(current.workflowId, runId, "instance.resumed", actor, {
          reason,
          snapshotDigest: current.snapshot ? primitiveDigest(current.snapshot) : null,
        });
        db.prepare(
          "UPDATE workflow_primitive_instances SET phase=?,diagnostic=NULL WHERE run_id=?",
        ).run(current.snapshot ? "executing" : "planning", runId);
        if (!current.snapshot)
          db.prepare(
            "UPDATE workflow_primitive_events SET run_id=? WHERE workflow_id=? AND entity_key=? AND run_id IS NULL",
          ).run(runId, current.workflowId, current.key);
        return requireInstance(runId);
      }),
  };
}
export type WorkflowPrimitivesStore = ReturnType<typeof createWorkflowPrimitivesStore>;
