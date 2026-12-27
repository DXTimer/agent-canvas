import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  validateWorkflowJsonSchemaDefinition,
  validateWorkflowJsonValue,
  workflowExecutableDigest,
  type AcceptWorkflowExternalEventResult,
  type AuthenticatedWorkflowExternalEvent,
  type WorkflowExecutableDocument,
  type WorkflowExternalEventContract,
  type WorkflowExternalEventTriggerDefinition,
  type WorkflowTriggerDelivery,
  type WorkflowTriggerDispatch,
  type WorkflowTriggerDispatchStatus,
  type WorkflowTriggerReceipt,
} from "@agent-canvas/shared";
import { now as systemNow, stableId } from "../system/ids";
import {
  createWorkflowControlRuntimeStore,
  type WorkflowControlRuntimeDatabase,
} from "./control-runtime-store";
import type { WorkflowExecutionRunTransactionCandidate } from "./execution-store";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type WorkflowTriggerDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
  readonly inTransaction: boolean;
};

export type WorkflowTriggerStoreErrorCode =
  | "event_invalid"
  | "event_contract_unknown"
  | "event_contract_invalid"
  | "delivery_collision"
  | "fact_collision"
  | "dispatch_unknown"
  | "lease_lost";

export class WorkflowTriggerStoreError extends Error {
  constructor(
    readonly code: WorkflowTriggerStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkflowTriggerStoreError";
  }
}

type WorkflowTriggerStoreOptions = {
  db: WorkflowTriggerDatabase;
  eventContracts: readonly WorkflowExternalEventContract[];
  now?: () => string;
};

export type AcceptWorkflowExternalEventBatchResult = {
  results: readonly AcceptWorkflowExternalEventResult[];
  matchedWaitIds: readonly string[];
};

const MAX_NORMALIZED_EVENT_BYTES = 64 * 1024;
const MAX_EVENT_FIELDS = 200;
const MAX_ID_LENGTH = 200;
const MAX_EVENT_BATCH_SIZE = 8;
const SHA256 = /^sha256:[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asText(value: unknown): string {
  return String(value);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function sha256(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex")}`;
}

function contractKey(contract: { capabilityId: string; version: number }): string {
  return `${contract.capabilityId}@${contract.version}`;
}

function assertBoundedId(value: string, path: string): void {
  if (!value.trim() || value.length > MAX_ID_LENGTH) {
    throw new WorkflowTriggerStoreError(
      "event_invalid",
      `${path} must be 1-${MAX_ID_LENGTH} characters.`,
    );
  }
}

function parseTimestamp(value: string, path: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    throw new WorkflowTriggerStoreError("event_invalid", `${path} must be an ISO timestamp.`);
  }
  return timestamp;
}

function receiptFromRow(row: Record<string, unknown>): WorkflowTriggerReceipt {
  return {
    id: asText(row.id),
    contract: {
      capabilityId: asText(row.event_capability_id),
      version: Number(row.event_contract_version),
    },
    integrationId: asText(row.integration_id),
    factId: asText(row.fact_id),
    factDigest: asText(row.fact_digest) as `sha256:${string}`,
    fields: JSON.parse(asText(row.fields_json)) as Record<string, unknown>,
    actor: JSON.parse(asText(row.actor_json)) as WorkflowTriggerReceipt["actor"],
    observedAt: asText(row.observed_at),
    acceptedAt: asText(row.accepted_at),
  };
}

function deliveryFromRow(row: Record<string, unknown>): WorkflowTriggerDelivery {
  return {
    integrationId: asText(row.integration_id),
    deliveryId: asText(row.delivery_id),
    receiptId: asText(row.receipt_id),
    transport: asText(row.transport),
    payloadDigest: asText(row.payload_digest) as `sha256:${string}`,
    receivedAt: asText(row.received_at),
  };
}

function dispatchFromRow(row: Record<string, unknown>): WorkflowTriggerDispatch {
  const record: WorkflowTriggerDispatch = {
    id: asText(row.id),
    receiptId: asText(row.receipt_id),
    workflowId: asText(row.workflow_id),
    workflowVersion: Number(row.workflow_version),
    workflowDigest: asText(row.workflow_digest),
    triggerId: asText(row.trigger_id),
    trigger: JSON.parse(asText(row.trigger_json)) as WorkflowExternalEventTriggerDefinition,
    inputs: JSON.parse(asText(row.inputs_json)) as Record<string, unknown>,
    runtimePolicy: JSON.parse(
      asText(row.runtime_policy_json),
    ) as WorkflowTriggerDispatch["runtimePolicy"],
    correlation: {
      kind: asText(row.correlation_kind) as "event" | "subject",
      key: asText(row.correlation_key),
    },
    status: asText(row.status) as WorkflowTriggerDispatchStatus,
    runId: asText(row.run_id),
    attempts: Number(row.attempts),
    availableAt: asText(row.available_at),
    createdAt: asText(row.created_at),
    updatedAt: asText(row.updated_at),
  };
  const optionals = {
    priorDispatchId: optionalText(row.prior_dispatch_id),
    priorRunId: optionalText(row.prior_run_id),
    leaseOwner: optionalText(row.lease_owner),
    leaseExpiresAt: optionalText(row.lease_expires_at),
    lastError: optionalText(row.last_error),
  };
  for (const [key, value] of Object.entries(optionals)) {
    if (value !== undefined) Object.assign(record, { [key]: value });
  }
  return record;
}

export function workflowTriggerRunProvenance(
  dispatch: Pick<WorkflowTriggerDispatch, "id" | "receiptId" | "triggerId">,
  receipt: WorkflowTriggerReceipt,
) {
  return {
    dispatchId: dispatch.id,
    receiptId: receipt.id,
    triggerId: dispatch.triggerId,
    contract: receipt.contract,
    integrationId: receipt.integrationId,
    factId: receipt.factId,
  };
}

function validateContract(contract: WorkflowExternalEventContract): void {
  assertBoundedId(contract.capabilityId, "event contract capabilityId");
  if (!Number.isInteger(contract.version) || contract.version <= 0) {
    throw new WorkflowTriggerStoreError(
      "event_contract_invalid",
      "Event contract version must be positive.",
    );
  }
  if (contract.fields.length > MAX_EVENT_FIELDS) {
    throw new WorkflowTriggerStoreError(
      "event_contract_invalid",
      "Event contract has too many fields.",
    );
  }
  const ids = new Set<string>();
  for (const field of contract.fields) {
    assertBoundedId(field.id, "event contract field id");
    if (ids.has(field.id)) {
      throw new WorkflowTriggerStoreError(
        "event_contract_invalid",
        `Duplicate event field ${field.id}.`,
      );
    }
    ids.add(field.id);
    const issues = validateWorkflowJsonSchemaDefinition(field.schema, `event.fields.${field.id}`);
    if (issues.length) {
      throw new WorkflowTriggerStoreError("event_contract_invalid", issues[0]!.message);
    }
  }
  if (contract.subjectKeyField && !ids.has(contract.subjectKeyField)) {
    throw new WorkflowTriggerStoreError(
      "event_contract_invalid",
      "Subject key field is not declared.",
    );
  }
  if (contract.repositorySubject && !ids.has(contract.repositorySubject.repositoryIdField)) {
    throw new WorkflowTriggerStoreError(
      "event_contract_invalid",
      "Repository subject field is not declared.",
    );
  }
}

function triggerMatches(
  trigger: WorkflowExternalEventTriggerDefinition,
  fields: Readonly<Record<string, unknown>>,
): boolean {
  return trigger.predicates.every((predicate) => {
    if (!(predicate.fieldId in fields)) return false;
    const actual = fields[predicate.fieldId];
    return predicate.operator === "equals"
      ? canonicalWorkflowJson(actual) === canonicalWorkflowJson(predicate.value)
      : predicate.values.some(
          (value) => canonicalWorkflowJson(actual) === canonicalWorkflowJson(value),
        );
  });
}

function validateTrigger(
  trigger: WorkflowExternalEventTriggerDefinition,
  executable: WorkflowExecutableDocument,
  contract: WorkflowExternalEventContract,
): void {
  const fields = new Map(contract.fields.map((field) => [field.id, field]));
  for (const predicate of trigger.predicates) {
    const field = fields.get(predicate.fieldId);
    if (!field) {
      throw new WorkflowTriggerStoreError(
        "event_contract_invalid",
        `Trigger ${trigger.id} uses unknown event field ${predicate.fieldId}.`,
      );
    }
    const values = predicate.operator === "equals" ? [predicate.value] : predicate.values;
    if (
      !values.length ||
      values.some((value) => validateWorkflowJsonValue(field.schema, value).length)
    ) {
      throw new WorkflowTriggerStoreError(
        "event_contract_invalid",
        `Trigger ${trigger.id} has an invalid predicate value for ${predicate.fieldId}.`,
      );
    }
  }
  const boundInputs = new Set<string>();
  for (const binding of trigger.inputBindings) {
    const field = fields.get(binding.fieldId);
    const input = executable.inputs.find((candidate) => candidate.id === binding.inputId);
    if (!field || !input) {
      throw new WorkflowTriggerStoreError(
        "event_contract_invalid",
        `Trigger ${trigger.id} has an unknown input binding.`,
      );
    }
    if (canonicalWorkflowJson(field.schema) !== canonicalWorkflowJson(input.schema)) {
      throw new WorkflowTriggerStoreError(
        "event_contract_invalid",
        `Trigger ${trigger.id} binding schemas differ for ${binding.inputId}.`,
      );
    }
    if (boundInputs.has(binding.inputId)) {
      throw new WorkflowTriggerStoreError(
        "event_contract_invalid",
        `Trigger ${trigger.id} binds ${binding.inputId} more than once.`,
      );
    }
    boundInputs.add(binding.inputId);
  }
  if (executable.inputs.some((input) => input.required && !boundInputs.has(input.id))) {
    throw new WorkflowTriggerStoreError(
      "event_contract_invalid",
      `Trigger ${trigger.id} leaves a required workflow input unbound.`,
    );
  }
  if (trigger.correlation.kind === "subject" && !contract.subjectKeyField) {
    throw new WorkflowTriggerStoreError(
      "event_contract_invalid",
      `Trigger ${trigger.id} requires a trusted subject key.`,
    );
  }
  if (trigger.runtimePolicy.context.kind === "subject_repository" && !contract.repositorySubject) {
    throw new WorkflowTriggerStoreError(
      "event_contract_invalid",
      `Trigger ${trigger.id} requires a trusted repository subject mapping.`,
    );
  }
}

export function createWorkflowTriggerStore({
  db,
  eventContracts,
  now = systemNow,
}: WorkflowTriggerStoreOptions) {
  const contracts = new Map<string, WorkflowExternalEventContract>();
  for (const contract of eventContracts) {
    validateContract(contract);
    const key = contractKey(contract);
    if (contracts.has(key)) {
      throw new WorkflowTriggerStoreError(
        "event_contract_invalid",
        `Duplicate event contract ${key}.`,
      );
    }
    contracts.set(key, contract);
  }
  const controlRuntime = createWorkflowControlRuntimeStore({
    db: db as unknown as WorkflowControlRuntimeDatabase,
  });

  const transact = <T>(operation: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    }
  };

  const readReceipt = (receiptId: string): WorkflowTriggerReceipt | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_trigger_receipts WHERE id = ?")
      .get(receiptId) as Record<string, unknown> | undefined;
    return row ? receiptFromRow(row) : undefined;
  };

  const readDispatch = (dispatchId: string): WorkflowTriggerDispatch | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_trigger_dispatches WHERE id = ?")
      .get(dispatchId) as Record<string, unknown> | undefined;
    return row ? dispatchFromRow(row) : undefined;
  };

  const listDispatchesForReceipt = (receiptId: string): WorkflowTriggerDispatch[] =>
    (
      db
        .prepare(
          "SELECT * FROM workflow_trigger_dispatches WHERE receipt_id = ? ORDER BY created_at, id",
        )
        .all(receiptId) as Array<Record<string, unknown>>
    ).map(dispatchFromRow);

  const synchronizeCompleted = (at: string): void => {
    const rows = db
      .prepare(
        `SELECT d.*, receipt.event_capability_id, receipt.event_contract_version,
                receipt.integration_id AS receipt_integration_id, receipt.fact_id,
                receipt.fact_digest, receipt.fields_json, receipt.actor_json,
                receipt.observed_at, receipt.accepted_at,
                run.inputs_json AS run_inputs_json,
                run.started_by_json AS run_started_by_json,
                run.trigger_provenance_json
         FROM workflow_trigger_dispatches d
         JOIN workflow_trigger_receipts receipt ON receipt.id = d.receipt_id
         JOIN workflow_execution_runs run
           ON run.id = d.run_id
          AND run.workflow_id = d.workflow_id
          AND run.workflow_version = d.workflow_version
          AND run.workflow_digest = d.workflow_digest
         WHERE d.status IN ('pending', 'leased', 'started')
           AND run.status IN ('succeeded', 'failed', 'cancelled')`,
      )
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const dispatch = dispatchFromRow(row);
      const receipt = receiptFromRow({
        ...row,
        id: row.receipt_id,
        integration_id: row.receipt_integration_id,
      });
      const exactRun =
        row.run_inputs_json === row.inputs_json &&
        row.run_started_by_json === row.actor_json &&
        row.trigger_provenance_json ===
          canonicalWorkflowJson(workflowTriggerRunProvenance(dispatch, receipt));
      if (exactRun) {
        db.prepare(
          "UPDATE workflow_trigger_dispatches SET status = 'completed', updated_at = ? WHERE id = ?",
        ).run(at, dispatch.id);
      }
    }
  };

  const validateEvent = (event: AuthenticatedWorkflowExternalEvent) => {
    assertBoundedId(event.integrationId, "integrationId");
    assertBoundedId(event.factId, "factId");
    assertBoundedId(event.deliveryId, "deliveryId");
    assertBoundedId(event.transport, "transport");
    if (event.actor.kind !== "system") {
      throw new WorkflowTriggerStoreError(
        "event_invalid",
        "Authenticated event actor must be system-owned.",
      );
    }
    assertBoundedId(event.actor.id, "actor.id");
    if (!SHA256.test(event.payloadDigest)) {
      throw new WorkflowTriggerStoreError(
        "event_invalid",
        "payloadDigest must be a lowercase sha256 digest.",
      );
    }
    if (event.ingressAuthority) {
      assertBoundedId(event.ingressAuthority.definitionId, "ingressAuthority.definitionId");
      if (
        !Number.isSafeInteger(event.ingressAuthority.definitionVersion) ||
        event.ingressAuthority.definitionVersion < 1
      ) {
        throw new WorkflowTriggerStoreError(
          "event_invalid",
          "ingressAuthority.definitionVersion must be a positive safe integer.",
        );
      }
      if (!SHA256.test(event.ingressAuthority.bindingDigest)) {
        throw new WorkflowTriggerStoreError(
          "event_invalid",
          "ingressAuthority.bindingDigest must be a lowercase sha256 digest.",
        );
      }
    }
    parseTimestamp(event.observedAt, "observedAt");
    const contract = contracts.get(contractKey(event.contract));
    if (!contract) {
      throw new WorkflowTriggerStoreError(
        "event_contract_unknown",
        `Unknown event contract ${contractKey(event.contract)}.`,
      );
    }
    if (!isRecord(event.fields)) {
      throw new WorkflowTriggerStoreError(
        "event_invalid",
        "Normalized event fields must be an object.",
      );
    }
    const entries = Object.entries(event.fields);
    const normalizedBytes = Buffer.byteLength(canonicalWorkflowJson(event.fields), "utf8");
    if (entries.length > MAX_EVENT_FIELDS || normalizedBytes > MAX_NORMALIZED_EVENT_BYTES) {
      throw new WorkflowTriggerStoreError(
        "event_invalid",
        "Normalized event exceeds its storage bound.",
      );
    }
    const declared = new Map(contract.fields.map((field) => [field.id, field]));
    for (const [fieldId, value] of entries) {
      const field = declared.get(fieldId);
      if (!field) {
        throw new WorkflowTriggerStoreError(
          "event_invalid",
          `Normalized event contains undeclared field ${fieldId}.`,
        );
      }
      const issues = validateWorkflowJsonValue(field.schema, value, `fields.${fieldId}`);
      if (issues.length) {
        throw new WorkflowTriggerStoreError("event_invalid", issues[0]!.message);
      }
    }
    return contract;
  };

  const matchStrictReceipt = (
    event: AuthenticatedWorkflowExternalEvent,
    receipt: WorkflowTriggerReceipt,
    newlyCreated: boolean,
    matchedWaitIds: Set<string>,
  ) => {
    if (!event.ingressAuthority) return;
    const strictReceipt = { ...receipt, ingressAuthority: event.ingressAuthority };
    if (newlyCreated) {
      controlRuntime.recordReceiptIngressAuthority({ receipt: strictReceipt });
    }
    for (const wait of controlRuntime.matchReceiptAgainstOpenWaits(strictReceipt)) {
      matchedWaitIds.add(wait.id);
    }
  };

  const acceptAuthenticatedEventWithinTransaction = (
    event: AuthenticatedWorkflowExternalEvent,
    contract: WorkflowExternalEventContract,
    acceptedAt: string,
    matchedWaitIds: Set<string>,
  ): AcceptWorkflowExternalEventResult => {
    return (() => {
      const fieldsJson = canonicalWorkflowJson(event.fields);
      const factDigest = sha256({
        contract: event.contract,
        integrationId: event.integrationId,
        factId: event.factId,
        fields: event.fields,
      });
      const existingDeliveryRow = db
        .prepare(
          `SELECT d.*, r.event_capability_id, r.event_contract_version, r.fact_id
           FROM workflow_trigger_deliveries d
           JOIN workflow_trigger_receipts r ON r.id = d.receipt_id
           WHERE d.integration_id = ? AND d.delivery_id = ?`,
        )
        .get(event.integrationId, event.deliveryId) as Record<string, unknown> | undefined;
      if (existingDeliveryRow) {
        const sameIdentity =
          asText(existingDeliveryRow.event_capability_id) === event.contract.capabilityId &&
          Number(existingDeliveryRow.event_contract_version) === event.contract.version &&
          asText(existingDeliveryRow.fact_id) === event.factId;
        if (asText(existingDeliveryRow.payload_digest) !== event.payloadDigest || !sameIdentity) {
          throw new WorkflowTriggerStoreError(
            "delivery_collision",
            `Delivery ${event.deliveryId} was already used with different authenticated content.`,
          );
        }
        const receipt = readReceipt(asText(existingDeliveryRow.receipt_id))!;
        matchStrictReceipt(event, receipt, false, matchedWaitIds);
        return {
          receipt,
          delivery: deliveryFromRow(existingDeliveryRow),
          dispatches: listDispatchesForReceipt(receipt.id),
          duplicateFact: true,
          duplicateDelivery: true,
        };
      }

      const existingReceiptRow = db
        .prepare(
          `SELECT * FROM workflow_trigger_receipts
           WHERE event_capability_id = ? AND event_contract_version = ?
             AND integration_id = ? AND fact_id = ?`,
        )
        .get(
          event.contract.capabilityId,
          event.contract.version,
          event.integrationId,
          event.factId,
        ) as Record<string, unknown> | undefined;

      let receipt: WorkflowTriggerReceipt;
      let duplicateFact = false;
      if (existingReceiptRow) {
        receipt = receiptFromRow(existingReceiptRow);
        duplicateFact = true;
        if (receipt.factDigest !== factDigest) {
          throw new WorkflowTriggerStoreError(
            "fact_collision",
            `Fact ${event.factId} was already normalized with different fields.`,
          );
        }
      } else {
        const receiptId = `workflow-trigger-receipt-${stableId(canonicalWorkflowJson({ contract: event.contract, integrationId: event.integrationId, factId: event.factId }))}`;
        db.prepare(
          `INSERT INTO workflow_trigger_receipts
           (id, event_capability_id, event_contract_version, integration_id, fact_id,
            fact_digest, fields_json, actor_json, observed_at, accepted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          receiptId,
          event.contract.capabilityId,
          event.contract.version,
          event.integrationId,
          event.factId,
          factDigest,
          fieldsJson,
          canonicalWorkflowJson({ kind: "system", id: event.actor.id }),
          event.observedAt,
          acceptedAt,
        );
        receipt = readReceipt(receiptId)!;
      }

      db.prepare(
        `INSERT INTO workflow_trigger_deliveries
         (integration_id, delivery_id, receipt_id, transport, payload_digest, received_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        event.integrationId,
        event.deliveryId,
        receipt.id,
        event.transport,
        event.payloadDigest,
        acceptedAt,
      );
      const delivery = deliveryFromRow(
        db
          .prepare(
            "SELECT * FROM workflow_trigger_deliveries WHERE integration_id = ? AND delivery_id = ?",
          )
          .get(event.integrationId, event.deliveryId) as Record<string, unknown>,
      );

      // A fact is matched exactly once. Retries add transport evidence but never
      // rematch a newly activated version or overturn an ignored decision.
      if (!duplicateFact) {
        synchronizeCompleted(acceptedAt);
        const activeRows = db
          .prepare(
            `SELECT r.id AS workflow_id, r.active_version, v.digest, v.executable_json
             FROM workflow_records r
             JOIN workflow_versions v
               ON v.workflow_id = r.id AND v.version = r.active_version
             WHERE r.active_version IS NOT NULL
             ORDER BY r.id`,
          )
          .all() as Array<Record<string, unknown>>;
        for (const row of activeRows) {
          const executableJson = asText(row.executable_json);
          const executable = JSON.parse(executableJson) as WorkflowExecutableDocument;
          if (
            executable.documentSchemaVersion !== 2 ||
            executableJson !== canonicalWorkflowJson(executable) ||
            asText(row.digest) !== workflowExecutableDigest(executable)
          ) {
            continue;
          }
          for (const trigger of executable.triggers) {
            if (
              trigger.kind !== "external_event" ||
              trigger.integrationId !== event.integrationId ||
              contractKey(trigger.eventContract) !== contractKey(event.contract)
            ) {
              continue;
            }
            validateTrigger(trigger, executable, contract);
            if (!triggerMatches(trigger, event.fields)) continue;
            if (
              trigger.correlation.kind === "subject" &&
              !Object.hasOwn(event.fields, contract.subjectKeyField!)
            ) {
              throw new WorkflowTriggerStoreError(
                "event_invalid",
                `Normalized event is missing trusted subject field ${contract.subjectKeyField!}.`,
              );
            }
            if (
              trigger.runtimePolicy.context.kind === "subject_repository" &&
              !Object.hasOwn(event.fields, contract.repositorySubject!.repositoryIdField)
            ) {
              throw new WorkflowTriggerStoreError(
                "event_invalid",
                `Normalized event is missing trusted repository field ${contract.repositorySubject!.repositoryIdField}.`,
              );
            }
            if (trigger.inputBindings.some((binding) => !(binding.fieldId in event.fields)))
              continue;
            const inputs = Object.fromEntries(
              trigger.inputBindings.map((binding) => [
                binding.inputId,
                event.fields[binding.fieldId],
              ]),
            );
            const workflowId = asText(row.workflow_id);
            const correlationKey =
              trigger.correlation.kind === "event"
                ? `event:${receipt.id}`
                : `subject:${stableId(canonicalWorkflowJson({ contract: event.contract, integrationId: event.integrationId, value: event.fields[contract.subjectKeyField!] }))}`;
            const identity = {
              receiptId: receipt.id,
              workflowId,
              version: Number(row.active_version),
              digest: asText(row.digest),
              triggerId: trigger.id,
            };
            const dispatchId = `workflow-trigger-dispatch-${stableId(canonicalWorkflowJson(identity))}`;
            const runId = `workflow-trigger-run-${stableId(canonicalWorkflowJson(identity))}`;
            const isLate = acceptedAt
              ? Date.parse(acceptedAt) - Date.parse(event.observedAt) >
                trigger.lateDelivery.maxAgeMs
              : false;
            let status: WorkflowTriggerDispatchStatus = isLate ? "ignored_stale" : "pending";
            let prior: Record<string, unknown> | undefined;
            if (!isLate && trigger.correlation.kind === "subject") {
              prior = db
                .prepare(
                  `SELECT id, run_id FROM workflow_trigger_dispatches
                   WHERE workflow_id = ? AND trigger_id = ? AND correlation_kind = 'subject'
                     AND correlation_key = ? AND status IN ('pending', 'leased', 'started')
                   ORDER BY created_at, id LIMIT 1`,
                )
                .get(workflowId, trigger.id, correlationKey) as Record<string, unknown> | undefined;
              if (prior) status = "ignored_active_subject";
            }
            db.prepare(
              `INSERT INTO workflow_trigger_dispatches
               (id, receipt_id, workflow_id, workflow_version, workflow_digest, trigger_id,
                trigger_json, inputs_json, runtime_policy_json, correlation_kind, correlation_key,
                status, prior_dispatch_id, prior_run_id, run_id, attempts, available_at,
                created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
            ).run(
              dispatchId,
              receipt.id,
              workflowId,
              Number(row.active_version),
              asText(row.digest),
              trigger.id,
              canonicalWorkflowJson(trigger),
              canonicalWorkflowJson(inputs),
              canonicalWorkflowJson(trigger.runtimePolicy),
              trigger.correlation.kind,
              correlationKey,
              status,
              prior ? asText(prior.id) : null,
              prior ? asText(prior.run_id) : null,
              runId,
              acceptedAt,
              acceptedAt,
              acceptedAt,
            );
          }
        }
      }
      matchStrictReceipt(event, receipt, !duplicateFact, matchedWaitIds);
      return {
        receipt,
        delivery,
        dispatches: listDispatchesForReceipt(receipt.id),
        duplicateFact,
        duplicateDelivery: false,
      };
    })();
  };

  const acceptAuthenticatedEvents = (
    events: readonly AuthenticatedWorkflowExternalEvent[],
  ): AcceptWorkflowExternalEventBatchResult => {
    if (!events.length || events.length > MAX_EVENT_BATCH_SIZE) {
      throw new WorkflowTriggerStoreError(
        "event_invalid",
        `Authenticated event batch must contain 1-${MAX_EVENT_BATCH_SIZE} events.`,
      );
    }
    const validated = events.map((event) => ({ event, contract: validateEvent(event) }));
    const factIdentities = new Set<string>();
    const deliveryIdentities = new Set<string>();
    for (const { event } of validated) {
      const factIdentity = canonicalWorkflowJson({
        integrationId: event.integrationId,
        contract: event.contract,
        factId: event.factId,
      });
      const deliveryIdentity = canonicalWorkflowJson({
        integrationId: event.integrationId,
        deliveryId: event.deliveryId,
      });
      if (factIdentities.has(factIdentity)) {
        throw new WorkflowTriggerStoreError(
          "event_invalid",
          `Authenticated event batch repeats fact ${event.factId}.`,
        );
      }
      if (deliveryIdentities.has(deliveryIdentity)) {
        throw new WorkflowTriggerStoreError(
          "event_invalid",
          `Authenticated event batch repeats delivery ${event.deliveryId}.`,
        );
      }
      factIdentities.add(factIdentity);
      deliveryIdentities.add(deliveryIdentity);
    }
    const acceptedAt = now();
    return transact(() => {
      const matchedWaitIds = new Set<string>();
      const results = validated.map(({ event, contract }) =>
        acceptAuthenticatedEventWithinTransaction(event, contract, acceptedAt, matchedWaitIds),
      );
      return { results, matchedWaitIds: [...matchedWaitIds].sort() };
    });
  };

  const acceptAuthenticatedEvent = (
    event: AuthenticatedWorkflowExternalEvent,
  ): AcceptWorkflowExternalEventResult => acceptAuthenticatedEvents([event]).results[0]!;

  const claimDispatches = (input: {
    owner: string;
    limit?: number;
    leaseMs?: number;
  }): WorkflowTriggerDispatch[] => {
    assertBoundedId(input.owner, "owner");
    const at = now();
    const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
    const leaseMs = Math.max(1_000, Math.min(input.leaseMs ?? 30_000, 5 * 60_000));
    return transact(() => {
      synchronizeCompleted(at);
      db.prepare(
        `UPDATE workflow_trigger_dispatches
         SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE status = 'leased' AND lease_expires_at <= ?`,
      ).run(at, at);
      const rows = db
        .prepare(
          `SELECT id FROM workflow_trigger_dispatches
           WHERE status = 'pending' AND available_at <= ?
           ORDER BY available_at, created_at, id LIMIT ?`,
        )
        .all(at, limit) as Array<Record<string, unknown>>;
      const expiresAt = new Date(Date.parse(at) + leaseMs).toISOString();
      for (const row of rows) {
        db.prepare(
          `UPDATE workflow_trigger_dispatches
           SET status = 'leased', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1,
               updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        ).run(input.owner, expiresAt, at, asText(row.id));
      }
      return rows.map((row) => readDispatch(asText(row.id))!).filter(Boolean);
    });
  };

  const requireLease = (
    dispatchId: string,
    owner: string,
    claimAttempt?: number,
  ): WorkflowTriggerDispatch => {
    const dispatch = readDispatch(dispatchId);
    if (!dispatch)
      throw new WorkflowTriggerStoreError(
        "dispatch_unknown",
        `Unknown trigger dispatch ${dispatchId}.`,
      );
    if (
      dispatch.status !== "leased" ||
      dispatch.leaseOwner !== owner ||
      (claimAttempt !== undefined && dispatch.attempts !== claimAttempt)
    ) {
      throw new WorkflowTriggerStoreError(
        "lease_lost",
        `Trigger dispatch ${dispatchId} is not leased by ${owner}.`,
      );
    }
    return dispatch;
  };

  const markStarted = (
    dispatchId: string,
    owner: string,
    claimAttempt?: number,
  ): WorkflowTriggerDispatch =>
    transact(() => {
      requireLease(dispatchId, owner, claimAttempt);
      const at = now();
      db.prepare(
        `UPDATE workflow_trigger_dispatches
         SET status = 'started', lease_owner = NULL, lease_expires_at = NULL,
             last_error = NULL, updated_at = ? WHERE id = ?`,
      ).run(at, dispatchId);
      return readDispatch(dispatchId)!;
    });

  const releaseDispatch = (input: {
    dispatchId: string;
    owner: string;
    claimAttempt?: number;
    error: string;
    maxAttempts: number;
    backoffMs: number;
  }): WorkflowTriggerDispatch =>
    transact(() => {
      const dispatch = requireLease(input.dispatchId, input.owner, input.claimAttempt);
      const at = now();
      const exhausted = dispatch.attempts >= input.maxAttempts;
      const availableAt = new Date(Date.parse(at) + Math.max(0, input.backoffMs)).toISOString();
      db.prepare(
        `UPDATE workflow_trigger_dispatches
         SET status = ?, lease_owner = NULL, lease_expires_at = NULL, available_at = ?,
             last_error = ?, updated_at = ? WHERE id = ?`,
      ).run(
        exhausted ? "failed" : "pending",
        availableAt,
        input.error.slice(0, 4_000),
        at,
        input.dispatchId,
      );
      return readDispatch(input.dispatchId)!;
    });

  const runStartPrecondition =
    (input: { dispatchId: string; owner: string; claimAttempt: number }) =>
    (candidate: WorkflowExecutionRunTransactionCandidate) => {
      if (!db.inTransaction) {
        throw new WorkflowTriggerStoreError(
          "lease_lost",
          "Trigger run authorization must execute inside the shared database transaction.",
        );
      }
      const row = db
        .prepare(
          `SELECT d.status, d.lease_owner, d.attempts, d.lease_expires_at, d.run_id,
                d.workflow_id, d.workflow_version, d.workflow_digest, d.inputs_json,
                d.receipt_id, d.trigger_id, receipt.event_capability_id,
                receipt.event_contract_version, receipt.integration_id, receipt.fact_id,
                receipt.actor_json
         FROM workflow_trigger_dispatches d
         JOIN workflow_trigger_receipts receipt ON receipt.id = d.receipt_id
         WHERE d.id = ?`,
        )
        .get(input.dispatchId) as Record<string, unknown> | undefined;
      const valid =
        row?.status === "leased" &&
        row.lease_owner === input.owner &&
        Number(row.attempts) === input.claimAttempt &&
        typeof row.lease_expires_at === "string" &&
        row.lease_expires_at > now() &&
        row.run_id === candidate.runId &&
        row.workflow_id === candidate.versionSnapshot.workflowId &&
        Number(row.workflow_version) === candidate.versionSnapshot.version &&
        row.workflow_digest === candidate.versionSnapshot.digest &&
        row.inputs_json === canonicalWorkflowJson(candidate.inputs) &&
        row.actor_json === canonicalWorkflowJson(candidate.startedBy) &&
        candidate.triggerProvenance?.dispatchId === input.dispatchId &&
        candidate.triggerProvenance?.receiptId === row.receipt_id &&
        candidate.triggerProvenance?.triggerId === row.trigger_id &&
        (candidate.triggerProvenance?.contract as { capabilityId?: unknown } | undefined)
          ?.capabilityId === row.event_capability_id &&
        (candidate.triggerProvenance?.contract as { version?: unknown } | undefined)?.version ===
          Number(row.event_contract_version) &&
        candidate.triggerProvenance?.integrationId === row.integration_id &&
        candidate.triggerProvenance?.factId === row.fact_id;
      if (!valid) {
        throw new WorkflowTriggerStoreError(
          "lease_lost",
          `Trigger dispatch ${input.dispatchId} is no longer authorized to create its run.`,
        );
      }
    };

  return {
    acceptAuthenticatedEvent,
    acceptAuthenticatedEvents,
    claimDispatches,
    markStarted,
    releaseDispatch,
    runStartPrecondition,
    synchronizeCompleted: () => transact(() => synchronizeCompleted(now())),
    getReceipt: readReceipt,
    getDispatch: readDispatch,
    listDispatchesForReceipt,
    getContract: (reference: { capabilityId: string; version: number }) =>
      contracts.get(contractKey(reference)),
  };
}

export type WorkflowTriggerStore = ReturnType<typeof createWorkflowTriggerStore>;
