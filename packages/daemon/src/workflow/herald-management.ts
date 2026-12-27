import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  type HeraldConsumerSourceConfig,
  type HeraldQueueIdentity,
  type WorkflowHeraldSourceDetail,
  type WorkflowHeraldSourceSummary,
  type WorkflowHeraldSourcesResponse,
  type WorkflowHeraldSourceResponse,
  type WorkflowAuthoredExecutableDocument,
  type BootstrapWorkflowHeraldSourceRequest,
  type WorkflowExternalEventInputBinding,
  type WorkflowExternalEventTriggerDefinition,
  type WorkflowTriggerRuntimeContextPolicy,
  type HeraldManagementCheck,
  type HeraldManagementConnectionState,
  type HeraldManagementObservedOperation,
  type HeraldManagementReceptionState,
  type GenericWebhookConsumerContext,
  type UpdateWorkflowHeraldSourceConfigRequest,
  type SetWorkflowHeraldSourceStatusRequest,
  type BindWorkflowHeraldSourceRequest,
  type BindWorkflowHeraldSourceResponse,
} from "@agent-canvas/shared";
import { now as systemNow, stableId } from "../system/ids";
import {
  configureWorkflowHeraldConsumer,
  installWorkflowHeraldSource,
  type WorkflowHeraldAdmissionDatabase,
} from "./herald-trigger-admission";
import {
  HeraldConsumerClient,
  HeraldConsumerClientError,
  HERALD_V3_SERVICE_INSTANCE_ID_PATTERN,
  validateHeraldAssertionKeySet,
  type HeraldAssertionKeyResponse,
  type HeraldV3AssertionKeyResponse,
  type HeraldV3EndpointInspection,
  type HeraldV3PollItem,
  type HeraldEndpointInspection,
} from "./herald-consumer-client";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

type Database = WorkflowHeraldAdmissionDatabase & {
  prepare(sql: string): Statement;
  exec(sql: string): unknown;
};
type SourceRow = Record<string, unknown>;

export class WorkflowHeraldManagementError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message);
    this.name = "WorkflowHeraldManagementError";
  }
}

type ManagementOptions = {
  db: Database;
  localHostId: string;
  resolveCredential: (credentialRef: string) => Promise<string> | string;
  assertLocalWritable: (operation: string) => void;
  now?: () => string;
  createClient?: (source: SourceRow) => HeraldConsumerClient;
  credentialReferenceAvailable?: (selector: string) => boolean;
  durableWritable?: () => boolean;
  runtimeContextAvailable?: (
    source: SourceRow,
    context: WorkflowTriggerRuntimeContextPolicy,
  ) => boolean;
  recordAudit?: (input: {
    action: string;
    actorKind: "user" | "daemon" | "system";
    actorId: string;
    sourceItemId: string;
    sourceRevisionId: string;
    outcome: "succeeded" | "failed" | "denied";
    detail?: Record<string, unknown>;
  }) => unknown;
};

function text(row: SourceRow, key: string): string {
  return String(row[key] ?? "");
}

function optionalText(row: SourceRow, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" && value ? value : undefined;
}

function numberValue(row: SourceRow, key: string): number {
  return Number(row[key]);
}

const INTEGRATION_ID_PATTERN = /^[a-z][a-z0-9_-]{2,255}$/u;

function validIntegrationId(value: unknown): value is string {
  return typeof value === "string" && INTEGRATION_ID_PATTERN.test(value.trim());
}

function sha256(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex")}`;
}

function queue(row: SourceRow): HeraldQueueIdentity {
  return {
    serviceInstanceId: text(row, "herald_service_id"),
    customerId: text(row, "customer_id"),
    endpointName: text(row, "endpoint_name"),
    incarnation: text(row, "endpoint_incarnation"),
  };
}

function consumer(row: SourceRow): HeraldConsumerSourceConfig | undefined {
  if (!optionalText(row, "consumer_data_url") || !optionalText(row, "consumer_credential_ref")) {
    return undefined;
  }
  return {
    dataUrl: text(row, "consumer_data_url"),
    credentialRef: text(row, "consumer_credential_ref"),
    pinnedServiceInstanceId: text(row, "pinned_service_instance_id"),
    pinnedAudience: text(row, "pinned_audience"),
    pinnedRingRevision: numberValue(row, "pinned_ring_revision"),
    pinnedAssertionKeys: JSON.parse(text(row, "pinned_assertion_keys_json")),
  };
}

function checkRow(db: Database, sourceId: string): SourceRow | undefined {
  return db
    .prepare("SELECT * FROM workflow_herald_source_checks WHERE source_id = ?")
    .get(sourceId) as SourceRow | undefined;
}

function activeRoute(db: Database, sourceId: string): SourceRow | undefined {
  return db
    .prepare(
      "SELECT * FROM workflow_herald_route_bindings WHERE source_id = ? AND status = 'active' ORDER BY binding_revision DESC LIMIT 1",
    )
    .get(sourceId) as SourceRow | undefined;
}

function databaseWritable(db: Database): boolean {
  // Readiness is also read inside activation's transaction. Probe a write under
  // a savepoint so a nested check cannot roll back the caller's runtime install.
  db.exec("SAVEPOINT herald_writable_probe");
  try {
    db.exec("UPDATE workflow_herald_sources SET id=id WHERE 0");
    return true;
  } catch {
    return false;
  } finally {
    db.exec("ROLLBACK TO SAVEPOINT herald_writable_probe");
    db.exec("RELEASE SAVEPOINT herald_writable_probe");
  }
}

function localPollerClaimable(db: Database, source: SourceRow, localHostId: string, at: string) {
  const lease = db
    .prepare(
      "SELECT host_id, owner_epoch, lease_expires_at, status FROM workflow_herald_poller_leases WHERE q = ? AND source_id = ?",
    )
    .get(text(source, "q"), text(source, "id")) as SourceRow | undefined;
  if (text(source, "host_id") !== localHostId || numberValue(source, "owner_epoch") <= 0)
    return false;
  if (!lease) return true;

  const sourceEpoch = numberValue(source, "owner_epoch");
  const leaseEpoch = numberValue(lease, "owner_epoch");
  if (leaseEpoch > sourceEpoch) return false;
  if (leaseEpoch === sourceEpoch && text(lease, "host_id") !== localHostId) return false;
  if (
    leaseEpoch === sourceEpoch &&
    text(lease, "status") === "active" &&
    text(lease, "lease_expires_at") > at
  )
    return false;
  return true;
}

function runtimeProfileReady(
  db: Database,
  trigger: WorkflowExternalEventTriggerDefinition,
  localHostId: string,
) {
  const profile = db
    .prepare(
      `SELECT p.provider_instance_id, provider.host_id, provider.enabled
       FROM workflow_execution_profiles p
       JOIN provider_instances provider ON provider.id = p.provider_instance_id
       WHERE p.id = ? AND p.version = ?`,
    )
    .get(trigger.runtimePolicy.profile.id, trigger.runtimePolicy.profile.version) as
    | SourceRow
    | undefined;
  return Boolean(
    profile && text(profile, "host_id") === localHostId && Number(profile.enabled) === 1,
  );
}

function runtimeContextReady(
  db: Database,
  source: SourceRow,
  context: WorkflowTriggerRuntimeContextPolicy,
  localHostId: string,
  available?: ManagementOptions["runtimeContextAvailable"],
) {
  if (available) return available(source, context);
  if (context.kind !== "fixed") return false;
  return Boolean(
    db
      .prepare("SELECT id FROM filesystem_contexts WHERE id = ? AND host_id = ?")
      .get(context.contextId, localHostId),
  );
}

function currentRouteIsValid(
  db: Database,
  source: SourceRow,
  route: SourceRow,
  localHostId: string,
  runtimeContextAvailable?: ManagementOptions["runtimeContextAvailable"],
): boolean {
  try {
    const workflow = db
      .prepare(
        "SELECT r.active_version, v.digest, v.executable_json FROM workflow_records r JOIN workflow_versions v ON v.workflow_id = r.id AND v.version = r.active_version WHERE r.id = ?",
      )
      .get(text(route, "workflow_id")) as SourceRow | undefined;
    if (
      !workflow ||
      numberValue(workflow, "active_version") !== numberValue(route, "workflow_version") ||
      text(workflow, "digest") !== text(route, "workflow_digest")
    )
      return false;
    const executable = JSON.parse(
      text(workflow, "executable_json"),
    ) as WorkflowAuthoredExecutableDocument;
    const trigger = executable.triggers.find(
      (candidate) =>
        candidate.kind === "external_event" && candidate.id === text(route, "trigger_id"),
    );
    if (
      executable.documentSchemaVersion !== 2 ||
      !trigger ||
      trigger.kind !== "external_event" ||
      trigger.integrationId !== text(source, "integration_id") ||
      !hasValidGenericTriggerMapping(executable, trigger) ||
      text(route, "integration_id") !== text(source, "integration_id") ||
      text(route, "trigger_json") !== canonicalWorkflowJson(trigger) ||
      text(route, "event_capability_id") !== trigger.eventContract.capabilityId ||
      numberValue(route, "event_contract_version") !== trigger.eventContract.version ||
      text(route, "input_mapping_json") !== canonicalWorkflowJson(trigger.inputBindings) ||
      text(route, "input_mapping_digest") !== sha256(trigger.inputBindings) ||
      text(route, "runtime_profile_id") !== trigger.runtimePolicy.profile.id ||
      numberValue(route, "runtime_profile_version") !== trigger.runtimePolicy.profile.version ||
      text(route, "runtime_context_json") !==
        canonicalWorkflowJson(trigger.runtimePolicy.context) ||
      text(route, "ingress_definition_id") !== text(source, "integration_definition_id") ||
      numberValue(route, "ingress_definition_version") !==
        numberValue(source, "integration_definition_version") ||
      text(route, "ingress_binding_digest") !== text(source, "authorization_binding_digest") ||
      !runtimeProfileReady(db, trigger, localHostId) ||
      !runtimeContextReady(
        db,
        source,
        trigger.runtimePolicy.context,
        localHostId,
        runtimeContextAvailable,
      )
    )
      return false;
    return true;
  } catch {
    return false;
  }
}

function genericReleaseForSource(db: Database, source: SourceRow): SourceRow | undefined {
  // Reception has its own CAS revisions on the source row. Retained immutable
  // releases keep the revision they were published against; queue identity,
  // policy, signing pins, and a current connection check still fence reception.
  return db
    .prepare(
      `SELECT r.release_json, r.manifest_digest, r.binding_id, r.binding_revision,
              r.source_id, r.source_revision, r.release_digest,
              b.state AS binding_state, m.manifest_json,
              l.lifecycle_json, l.state AS lifecycle_state
       FROM canvas_trigger_releases r
       JOIN canvas_trigger_bindings b
         ON b.release_digest = r.release_digest AND b.binding_revision = r.binding_revision
       JOIN canvas_trigger_manifests m ON m.digest = r.manifest_digest
       LEFT JOIN canvas_trigger_release_lifecycle l ON l.release_digest = r.release_digest
       WHERE r.source_id = ? AND r.source_revision <= ?
         AND b.state = 'active'
       ORDER BY r.created_at DESC LIMIT 1`,
    )
    .get(text(source, "id"), numberValue(source, "revision")) as SourceRow | undefined;
}

function genericBindingIsValid(db: Database, source: SourceRow): boolean {
  const row = genericReleaseForSource(db, source);
  if (!row || text(row, "lifecycle_state") !== "published") return false;
  try {
    const release = JSON.parse(text(row, "release_json")) as Record<string, unknown>;
    const manifest = JSON.parse(text(row, "manifest_json")) as Record<string, unknown>;
    const lifecycle = row.lifecycle_json
      ? (JSON.parse(text(row, "lifecycle_json")) as Record<string, unknown>)
      : undefined;
    const sourceRef = release.source_id as string;
    const sourceRevision = Number(release.source_revision);
    return (
      sourceRef === text(source, "id") &&
      sourceRevision <= numberValue(source, "revision") &&
      release.release_digest === text(row, "release_digest") &&
      Boolean(manifest.source) &&
      (manifest.source as Record<string, unknown>).source_id === sourceRef &&
      Number((manifest.source as Record<string, unknown>).source_revision) === sourceRevision &&
      lifecycle?.release_digest === release.release_digest &&
      Number(lifecycle.admission_fence) >= 0
    );
  } catch {
    return false;
  }
}

function genericPolicyDigestForSource(db: Database, source: SourceRow): string | undefined {
  const row = genericReleaseForSource(db, source);
  if (!row) return undefined;
  try {
    const manifest = JSON.parse(text(row, "manifest_json")) as Record<string, unknown>;
    const transport = manifest.transport as Record<string, unknown> | undefined;
    return typeof transport?.policy_digest === "string" ? transport.policy_digest : undefined;
  } catch {
    return undefined;
  }
}

function genericV3ItemIsBound(db: Database, source: SourceRow, item: HeraldV3PollItem): boolean {
  try {
    const assertion = item.assertion as Record<string, unknown>;
    const payload = assertion.payload as Record<string, unknown>;
    const q = payload.q as Record<string, unknown>;
    const context = payload.consumer_context as GenericWebhookConsumerContext;
    const expectedQueue = queue(source);
    if (
      q.service_instance_id !== expectedQueue.serviceInstanceId ||
      q.customer_id !== expectedQueue.customerId ||
      q.endpoint_id !== expectedQueue.endpointName ||
      q.incarnation !== expectedQueue.incarnation ||
      payload.audience !== text(source, "pinned_audience") ||
      (payload.policy as Record<string, unknown> | undefined)?.digest !== item.policyDigest ||
      context.source_id !== text(source, "id")
    )
      return false;
    const policyDigest = genericPolicyDigestForSource(db, source);
    if (policyDigest && item.policyDigest !== policyDigest) return false;
    const release = genericReleaseForSource(db, source);
    if (release) {
      const expected = JSON.parse(text(release, "release_json")) as Record<string, unknown>;
      const lifecycle = JSON.parse(text(release, "lifecycle_json")) as Record<string, unknown>;
      const expectedContext = {
        source_id: expected.source_id,
        source_revision: expected.source_revision,
        release_id: expected.release_id,
        release_digest: expected.release_digest,
        workflow_id: expected.workflow_id,
        workflow_version: expected.workflow_version,
        workflow_digest: expected.workflow_digest,
        trigger_id: expected.trigger_id,
        binding_id: expected.binding_id,
        binding_revision: expected.binding_revision,
        output_contract_digest: expected.output_contract_digest,
        semantic_definition_digest: expected.semantic_definition_digest,
        authorization_scope_id: expected.authorization_scope_id,
        admission_fence: Number(lifecycle.admission_fence),
      };
      if (canonicalWorkflowJson(context) !== canonicalWorkflowJson(expectedContext)) return false;
    } else if (context.source_revision !== numberValue(source, "revision")) return false;
    return true;
  } catch {
    return false;
  }
}

const REQUIRED_HERALD_CONSUMER_CAPABILITIES = [
  "inspect",
  "poll",
  "ack",
  "nack",
  "heartbeat",
] as const;

function requiredHeraldCapabilitiesReady(capabilities: Readonly<Record<string, boolean>>): boolean {
  return REQUIRED_HERALD_CONSUMER_CAPABILITIES.every((capability) => capabilities[capability]);
}

/**
 * Validate the shape of an agent-authored external trigger at the binding
 * boundary. Contract-specific field schemas are checked when the workflow is
 * activated; here we retain the immutable trigger mapping and reject malformed
 * or ambiguous mappings before they can become a Herald route.
 */
function hasValidGenericTriggerMapping(
  executable: WorkflowAuthoredExecutableDocument,
  trigger: WorkflowExternalEventTriggerDefinition,
): boolean {
  if (
    !trigger.eventContract.capabilityId.trim() ||
    !Number.isSafeInteger(trigger.eventContract.version) ||
    trigger.eventContract.version < 1
  )
    return false;
  const inputIds = new Set(executable.inputs.map((input) => input.id));
  const fields = new Set<string>();
  const boundInputs = new Set<string>();
  if (trigger.inputBindings.length > 200) return false;
  for (const binding of trigger.inputBindings) {
    if (
      !binding.fieldId.trim() ||
      !binding.inputId.trim() ||
      fields.has(binding.fieldId) ||
      boundInputs.has(binding.inputId) ||
      !inputIds.has(binding.inputId)
    )
      return false;
    fields.add(binding.fieldId);
    boundInputs.add(binding.inputId);
  }
  return trigger.predicates.every(
    (predicate) =>
      predicate.fieldId.trim() &&
      (predicate.operator === "equals" ||
        (predicate.operator === "in" && predicate.values.length > 0)),
  );
}

function observedOperation(db: Database, sourceId: string): HeraldManagementObservedOperation {
  const row = db
    .prepare(
      `SELECT * FROM (
        SELECT ack_state, admission_outcome, updated_at FROM workflow_herald_settlement_attempts WHERE source_id = ?
        UNION ALL
        SELECT d.state AS ack_state, 'dispatched' AS admission_outcome, d.updated_at
        FROM canvas_trigger_dispatch_deliveries d JOIN canvas_trigger_inbox i ON i.message_id = d.message_id WHERE i.source_id = ?
       ) ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(sourceId, sourceId) as SourceRow | undefined;
  if (!row) return "unknown";
  if (text(row, "ack_state") === "acked") return "acked";
  if (text(row, "admission_outcome") === "dispatched") return "admitted";
  return "failed";
}

function receptionState(
  source: SourceRow,
  route: SourceRow | undefined,
  operation: HeraldManagementObservedOperation,
): HeraldManagementReceptionState {
  if (text(source, "status") === "disabled") return "disabled";
  if (text(source, "authorization_status") !== "active" || !route) return "blocked";
  if (operation === "failed") return "backing_off";
  if (operation === "polling" || operation === "admitted" || operation === "acked")
    return "receiving";
  return "enabled";
}

function connectionState(
  source: SourceRow,
  check: SourceRow | undefined,
): HeraldManagementConnectionState {
  if (!check) return "unchecked";
  if (numberValue(check, "source_revision") !== numberValue(source, "revision")) return "stale";
  return text(check, "state") as HeraldManagementConnectionState;
}

function configurationState(row: SourceRow): "absent" | "incomplete" | "configured" {
  const values = [
    row.consumer_data_url,
    row.consumer_credential_ref,
    row.pinned_service_instance_id,
    row.pinned_audience,
    row.pinned_ring_revision,
  ];
  if (values.every((value) => value === null || value === undefined)) return "absent";
  return values.every((value) => value !== null && value !== undefined)
    ? "configured"
    : "incomplete";
}

function readiness(
  db: Database,
  localHostId: string,
  source: SourceRow,
  route: SourceRow | undefined,
  check: SourceRow | undefined,
  at: string,
  runtimeContextAvailable: ManagementOptions["runtimeContextAvailable"],
  durableWritable: () => boolean,
): "ready" | "not_ready" | "unknown" {
  if (!check) return "unknown";
  if (
    connectionState(source, check) !== "passed" ||
    configurationState(source) !== "configured" ||
    text(source, "authorization_status") !== "active" ||
    (!route
      ? !genericBindingIsValid(db, source)
      : !currentRouteIsValid(db, source, route, localHostId, runtimeContextAvailable)) ||
    !localPollerClaimable(db, source, localHostId, at) ||
    !durableWritable()
  )
    return "not_ready";
  if (numberValue(check, "source_revision") !== numberValue(source, "revision")) return "unknown";
  return "ready";
}

function mapCheck(row: SourceRow | undefined): HeraldManagementCheck | undefined {
  if (!row) return undefined;
  return {
    sourceRevision: numberValue(row, "source_revision"),
    state: text(row, "state") as HeraldManagementCheck["state"],
    ...(optionalText(row, "observed_at") ? { observedAt: text(row, "observed_at") } : {}),
    ...(row.queue_depth === null ? {} : { queueDepth: numberValue(row, "queue_depth") }),
    ...(row.dlq_depth === null ? {} : { dlqDepth: numberValue(row, "dlq_depth") }),
    ...(optionalText(row, "service_instance_id")
      ? { serviceInstanceId: text(row, "service_instance_id") }
      : {}),
    ...(optionalText(row, "audience") ? { audience: text(row, "audience") } : {}),
    ...(row.ring_revision === null ? {} : { ringRevision: numberValue(row, "ring_revision") }),
    capabilities: JSON.parse(text(row, "capabilities_json") || "{}"),
    ...(optionalText(row, "diagnostic") ? { diagnostic: text(row, "diagnostic") } : {}),
  };
}

function summary(
  db: Database,
  source: SourceRow,
  localHostId: string,
  at: string,
  runtimeContextAvailable: ManagementOptions["runtimeContextAvailable"],
  durableWritable: () => boolean,
): WorkflowHeraldSourceSummary {
  const legacyRoute = activeRoute(db, text(source, "id"));
  const generic = genericBindingIsValid(db, source)
    ? genericReleaseForSource(db, source)
    : undefined;
  const genericRelease = generic
    ? (JSON.parse(text(generic, "release_json")) as SourceRow)
    : undefined;
  const route =
    legacyRoute ??
    (genericRelease
      ? {
          ...genericRelease,
          id: genericRelease.binding_id,
          event_capability_id: String(
            (JSON.parse(text(generic!, "manifest_json")) as SourceRow).event_key,
          ).replace(/@[0-9]+$/u, ""),
          event_contract_version: 1,
        }
      : undefined);
  const check = checkRow(db, text(source, "id"));
  const operation = observedOperation(db, text(source, "id"));
  const routeReady = Boolean(
    genericRelease ||
    (legacyRoute &&
      currentRouteIsValid(db, source, legacyRoute, localHostId, runtimeContextAvailable)),
  );
  return {
    id: text(source, "id"),
    label:
      route && optionalText(route, "event_capability_id")
        ? `${text(route, "event_capability_id")}@${numberValue(route, "event_contract_version")}`
        : "Unbound Herald source",
    integrationId: text(source, "integration_id"),
    repositoryId: text(source, "repository_id"),
    endpointName: text(source, "endpoint_name"),
    customerId: text(source, "customer_id"),
    status: text(source, "status") as "active" | "disabled",
    sourceRevision: numberValue(source, "revision"),
    configuration: configurationState(source),
    connection: connectionState(source, check),
    reception: receptionState(source, routeReady ? route : undefined, operation),
    observedOperation: operation,
    readiness: readiness(
      db,
      localHostId,
      source,
      legacyRoute,
      check,
      at,
      runtimeContextAvailable,
      durableWritable,
    ),
    ...(routeReady
      ? {
          route: {
            bindingId: text(route!, "id"),
            workflowId: text(route!, "workflow_id"),
            workflowVersion: numberValue(route!, "workflow_version"),
            workflowDigest: text(route!, "workflow_digest"),
            triggerId: text(route!, "trigger_id"),
          },
        }
      : {}),
    updatedAt: text(source, "updated_at"),
  };
}

function eventEvidence(db: Database, sourceId: string) {
  const rows = db
    .prepare(
      "SELECT id, message_id, created_at, terminal_decision, assertion_id, semantic_fact, dispatch_refs_json FROM workflow_herald_inbox WHERE source_id = ? ORDER BY created_at DESC, id DESC LIMIT 20",
    )
    .all(sourceId) as SourceRow[];
  const legacy = rows.map((row) => {
    const dispatchIds = JSON.parse(text(row, "dispatch_refs_json")) as string[];
    const dispatches = dispatchIds.flatMap((id) => {
      const dispatch = db
        .prepare(
          "SELECT id, workflow_id, workflow_version, status, run_id FROM workflow_trigger_dispatches WHERE id = ?",
        )
        .get(id) as SourceRow | undefined;
      return dispatch
        ? [
            {
              id: text(dispatch, "id"),
              workflowId: text(dispatch, "workflow_id"),
              workflowVersion: numberValue(dispatch, "workflow_version"),
              status: text(dispatch, "status") as never,
              runId: text(dispatch, "run_id"),
            },
          ]
        : [];
    });
    return {
      inboxId: text(row, "id"),
      messageId: text(row, "message_id"),
      admittedAt: text(row, "created_at"),
      decision: text(row, "terminal_decision"),
      assertionId: text(row, "assertion_id"),
      factId: text(row, "semantic_fact"),
      dispatches,
    };
  });
  const generic = db
    .prepare(
      `SELECT i.message_id, i.created_at, i.state, i.semantic_fact_id,
       d.dispatch_id, d.workflow_run_id, r.workflow_id, r.workflow_version
     FROM canvas_trigger_inbox i
     LEFT JOIN canvas_trigger_dispatches d ON d.dispatch_id = i.dispatch_id
     JOIN canvas_trigger_releases r ON r.release_digest = i.release_digest
     WHERE i.source_id = ? ORDER BY i.created_at DESC LIMIT 20`,
    )
    .all(sourceId) as SourceRow[];
  return [
    ...legacy,
    ...generic.map((row) => ({
      inboxId: text(row, "message_id"),
      messageId: text(row, "message_id"),
      admittedAt: text(row, "created_at"),
      decision: text(row, "state"),
      assertionId: text(row, "message_id"),
      factId: text(row, "semantic_fact_id"),
      dispatches: optionalText(row, "dispatch_id")
        ? [
            {
              id: text(row, "dispatch_id"),
              workflowId: text(row, "workflow_id"),
              workflowVersion: numberValue(row, "workflow_version"),
              status: (optionalText(row, "workflow_run_id") ? "started" : "pending") as
                | "started"
                | "pending",
              runId: text(row, "workflow_run_id"),
            },
          ]
        : [],
    })),
  ]
    .sort((a, b) => b.admittedAt.localeCompare(a.admittedAt))
    .slice(0, 20);
}

function detail(
  db: Database,
  source: SourceRow,
  localHostId: string,
  at: string,
  runtimeContextAvailable: ManagementOptions["runtimeContextAvailable"],
  durableWritable: () => boolean,
): WorkflowHeraldSourceDetail {
  const sourceId = text(source, "id");
  const base = summary(db, source, localHostId, at, runtimeContextAvailable, durableWritable);
  const check = checkRow(db, sourceId);
  const pending = db
    .prepare(
      `SELECT COUNT(*) AS count, MIN(created_at) AS oldest FROM (
        SELECT created_at FROM workflow_herald_settlement_attempts WHERE source_id = ? AND ack_state IN ('ack_pending', 'uncertain')
        UNION ALL SELECT d.created_at FROM canvas_trigger_dispatch_deliveries d JOIN canvas_trigger_inbox i ON i.message_id = d.message_id WHERE i.source_id = ? AND d.state IN ('pending', 'uncertain')
      )`,
    )
    .get(sourceId, sourceId) as SourceRow;
  const quarantine = db
    .prepare("SELECT COUNT(*) AS count FROM workflow_herald_quarantines WHERE source_id = ?")
    .get(sourceId) as SourceRow;
  const latest = db
    .prepare(
      "SELECT MAX(created_at) AS last_admission FROM (SELECT created_at FROM workflow_herald_inbox WHERE source_id = ? UNION ALL SELECT created_at FROM canvas_trigger_inbox WHERE source_id = ?)",
    )
    .get(sourceId, sourceId) as SourceRow;
  const latestAck = db
    .prepare(
      "SELECT MAX(settled_at) AS last_ack FROM (SELECT settled_at FROM workflow_herald_settlement_attempts WHERE source_id = ? AND ack_state = 'acked' UNION ALL SELECT d.updated_at AS settled_at FROM canvas_trigger_dispatch_deliveries d JOIN canvas_trigger_inbox i ON i.message_id = d.message_id WHERE i.source_id = ? AND d.state = 'acked')",
    )
    .get(sourceId, sourceId) as SourceRow;
  const latestPoll = db
    .prepare(
      "SELECT MAX(updated_at) AS last_poll FROM workflow_herald_poller_leases WHERE source_id = ?",
    )
    .get(sourceId) as SourceRow;
  const sourceConsumer = consumer(source);
  return {
    ...base,
    ...(sourceConsumer
      ? {
          config: {
            dataUrl: sourceConsumer.dataUrl,
            endpointName: text(source, "endpoint_name"),
            pinnedServiceInstanceId: sourceConsumer.pinnedServiceInstanceId,
            pinnedAudience: sourceConsumer.pinnedAudience,
            pinnedRingRevision: sourceConsumer.pinnedRingRevision,
            pinnedAssertionKeyIds: sourceConsumer.pinnedAssertionKeys.map((key) => key.kid),
          },
        }
      : {}),
    queue: queue(source),
    authorization: {
      bindingId: text(source, "authorization_binding_id"),
      revision: numberValue(source, "authorization_binding_revision"),
      status: text(source, "authorization_status") as "active" | "revoked" | "missing",
    },
    ...(check ? { check: mapCheck(check) } : {}),
    observed: {
      ...(optionalText(latestPoll, "last_poll")
        ? { lastPollAt: text(latestPoll, "last_poll") }
        : {}),
      ...(optionalText(latest, "last_admission")
        ? { lastAdmissionAt: text(latest, "last_admission") }
        : {}),
      ...(optionalText(latestAck, "last_ack") ? { lastAckAt: text(latestAck, "last_ack") } : {}),
      pendingSettlementCount: numberValue(pending, "count"),
      ...(optionalText(pending, "oldest")
        ? { oldestPendingSettlementAt: text(pending, "oldest") }
        : {}),
      quarantineCount: numberValue(quarantine, "count"),
    },
    recentEvents: eventEvidence(db, sourceId),
  };
}

function sourceOrThrow(db: Database, sourceId: string, localHostId: string): SourceRow {
  const source = db
    .prepare("SELECT * FROM workflow_herald_sources WHERE id = ? AND host_id = ?")
    .get(sourceId, localHostId) as SourceRow | undefined;
  if (!source)
    throw new WorkflowHeraldManagementError("source_unknown", "Unknown local Herald source.", 404);
  return source;
}

function transact<T>(db: Database, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* preserve the source error */
    }
    throw error;
  }
}

function expectedSource(source: SourceRow, revision: number) {
  if (numberValue(source, "revision") !== revision) {
    throw new WorkflowHeraldManagementError(
      "source_revision_conflict",
      "The Herald source changed; reload before continuing.",
    );
  }
}

export function createWorkflowHeraldManagementService(options: ManagementOptions) {
  const now = options.now ?? systemNow;
  const durableWritable = options.durableWritable ?? (() => databaseWritable(options.db));
  const sourceClient = (source: SourceRow) =>
    options.createClient?.(source) ??
    new HeraldConsumerClient({
      dataUrl: text(source, "consumer_data_url"),
      endpointName: text(source, "endpoint_name"),
      credentialRef: text(source, "consumer_credential_ref"),
      resolveCredential: options.resolveCredential,
    });

  const read = (sourceId: string): WorkflowHeraldSourceResponse => ({
    source: detail(
      options.db,
      sourceOrThrow(options.db, sourceId, options.localHostId),
      options.localHostId,
      now(),
      options.runtimeContextAvailable,
      durableWritable,
    ),
  });
  const list = (): WorkflowHeraldSourcesResponse => ({
    sources: (
      options.db
        .prepare("SELECT * FROM workflow_herald_sources WHERE host_id = ? ORDER BY id")
        .all(options.localHostId) as SourceRow[]
    ).map((source) =>
      summary(
        options.db,
        source,
        options.localHostId,
        now(),
        options.runtimeContextAvailable,
        durableWritable,
      ),
    ),
  });

  const updateConfig = (
    sourceId: string,
    request: UpdateWorkflowHeraldSourceConfigRequest,
  ): WorkflowHeraldSourceResponse => {
    options.assertLocalWritable("Configure Herald workflow source");
    if (!HERALD_V3_SERVICE_INSTANCE_ID_PATTERN.test(request.pinnedServiceInstanceId))
      throw new WorkflowHeraldManagementError(
        "invalid_configuration",
        "The Herald service instance identity must be a 64-character lowercase hexadecimal value.",
        422,
      );
    if (
      options.credentialReferenceAvailable &&
      !options.credentialReferenceAvailable(request.credentialRefSelector)
    )
      throw new WorkflowHeraldManagementError(
        "invalid_configuration",
        "The selected credential backend reference is unavailable.",
        422,
      );
    const config: HeraldConsumerSourceConfig = {
      dataUrl: request.dataUrl,
      credentialRef: request.credentialRefSelector,
      pinnedServiceInstanceId: request.pinnedServiceInstanceId,
      pinnedAudience: request.pinnedAudience,
      pinnedRingRevision: request.pinnedRingRevision,
      pinnedAssertionKeys: request.pinnedAssertionKeys,
    };
    const result = transact(options.db, () => {
      const source = sourceOrThrow(options.db, sourceId, options.localHostId);
      expectedSource(source, request.expectedSourceRevision);
      if (text(source, "status") !== "disabled")
        throw new WorkflowHeraldManagementError(
          "source_not_disabled",
          "Disable the source before changing its configuration.",
        );
      if (text(source, "herald_service_id") !== request.pinnedServiceInstanceId)
        throw new WorkflowHeraldManagementError(
          "invalid_configuration",
          "The pinned Herald service instance must match the source queue identity.",
          422,
        );
      configureWorkflowHeraldConsumer(options.db, sourceId, config, now());
      options.db
        .prepare("DELETE FROM workflow_herald_source_checks WHERE source_id = ?")
        .run(sourceId);
      options.recordAudit?.({
        action: "workflow-herald.configure",
        actorKind: "user",
        actorId: "control",
        sourceItemId: sourceId,
        sourceRevisionId: String(request.expectedSourceRevision),
        outcome: "succeeded",
      });
    });
    void result;
    return read(sourceId);
  };

  const bootstrap = (
    request: BootstrapWorkflowHeraldSourceRequest,
  ): WorkflowHeraldSourceResponse => {
    options.assertLocalWritable("Bootstrap Herald workflow source");
    if (!validIntegrationId(request.integrationId))
      throw new WorkflowHeraldManagementError(
        "invalid_configuration",
        "The selected integration id is invalid.",
        422,
      );
    if (
      !HERALD_V3_SERVICE_INSTANCE_ID_PATTERN.test(request.pinnedServiceInstanceId) ||
      request.queue.serviceInstanceId !== request.pinnedServiceInstanceId
    )
      throw new WorkflowHeraldManagementError(
        "invalid_configuration",
        "The Herald service instance identity must be the exact 64-character pinned queue identity.",
        422,
      );
    const integrationId = request.integrationId.trim();
    if (
      options.credentialReferenceAvailable &&
      !options.credentialReferenceAvailable(request.credentialRefSelector)
    )
      throw new WorkflowHeraldManagementError(
        "invalid_configuration",
        "The selected credential backend reference is unavailable.",
        422,
      );
    if (!durableWritable())
      throw new WorkflowHeraldManagementError(
        "source_not_ready",
        "The local daemon database is not writable for durable source provisioning.",
      );
    const queueJson = canonicalWorkflowJson(request.queue);
    const authoritySeed = canonicalWorkflowJson({
      object: "workflow_herald_operator_source",
      integrationId,
      queue: request.queue,
      repositoryId: request.repositoryId,
    });
    const sourceId = `herald-${stableId(authoritySeed)}`;
    const authorizationBindingId = `herald-auth-${stableId(authoritySeed)}`;
    const authorizationBindingDigest = sha256({
      object: "workflow_herald_operator_authority",
      sourceId,
      queue: request.queue,
      repositoryId: request.repositoryId,
    }) as `sha256:${string}`;
    const createdSourceId = transact(options.db, () => {
      const existingRows = options.db
        .prepare("SELECT * FROM workflow_herald_sources WHERE q = ? OR integration_id = ?")
        .all(queueJson, integrationId) as SourceRow[];
      const existing = existingRows[0];
      const sameIntent = Boolean(
        existingRows.length === 1 &&
        existing &&
        text(existing, "id") === sourceId &&
        text(existing, "host_id") === options.localHostId &&
        text(existing, "integration_id") === integrationId &&
        text(existing, "repository_id") === request.repositoryId &&
        text(existing, "audience") === request.pinnedAudience &&
        text(existing, "consumer_data_url") === request.dataUrl &&
        text(existing, "consumer_credential_ref") === request.credentialRefSelector &&
        text(existing, "pinned_service_instance_id") === request.pinnedServiceInstanceId &&
        text(existing, "pinned_audience") === request.pinnedAudience &&
        numberValue(existing, "pinned_ring_revision") === request.pinnedRingRevision &&
        text(existing, "pinned_assertion_keys_json") ===
          canonicalWorkflowJson(request.pinnedAssertionKeys),
      );
      if (existing) {
        if (!sameIntent)
          throw new WorkflowHeraldManagementError(
            "source_bootstrap_conflict",
            "A Herald source already owns this queue with different operator intent.",
          );
        return sourceId;
      }
      installWorkflowHeraldSource(
        options.db,
        {
          id: sourceId,
          integrationId,
          integrationDefinitionId: "herald",
          integrationDefinitionVersion: 7,
          queue: request.queue,
          audience: request.pinnedAudience,
          repositoryId: request.repositoryId,
          ownerHostId: options.localHostId,
          ownerEpoch: 1,
          sourceRevision: 1,
          authorizationBindingId,
          authorizationBindingRevision: 1,
          authorizationBindingDigest,
          authorizationStatus: "active",
          status: "disabled",
          consumer: {
            dataUrl: request.dataUrl,
            credentialRef: request.credentialRefSelector,
            pinnedServiceInstanceId: request.pinnedServiceInstanceId,
            pinnedAudience: request.pinnedAudience,
            pinnedRingRevision: request.pinnedRingRevision,
            pinnedAssertionKeys: request.pinnedAssertionKeys,
          },
        },
        now(),
      );
      options.recordAudit?.({
        action: "workflow-herald.bootstrap",
        actorKind: "user",
        actorId: "local-operator",
        sourceItemId: sourceId,
        sourceRevisionId: "1",
        outcome: "succeeded",
      });
      return sourceId;
    });
    return read(createdSourceId);
  };

  const check = async (sourceId: string): Promise<WorkflowHeraldSourceResponse> => {
    const source = sourceOrThrow(options.db, sourceId, options.localHostId);
    const revision = numberValue(source, "revision");
    const at = now();
    let state: HeraldManagementCheck["state"] = "failed";
    let inspection: HeraldEndpointInspection | undefined;
    let keys: HeraldAssertionKeyResponse | undefined;
    let v3Inspection: HeraldV3EndpointInspection | undefined;
    let v3Keys: HeraldV3AssertionKeyResponse | undefined;
    let diagnostic = "connection_failed";
    try {
      if (!consumer(source))
        throw new HeraldConsumerClientError("invalid", "configuration_incomplete");
      if (!HERALD_V3_SERVICE_INSTANCE_ID_PATTERN.test(text(source, "pinned_service_instance_id")))
        throw new HeraldConsumerClientError("invalid", "service_instance_id_invalid");
      if (text(source, "herald_service_id") !== text(source, "pinned_service_instance_id"))
        throw new HeraldConsumerClientError("stale", "configured_identity_mismatch");
      if (
        options.credentialReferenceAvailable &&
        !options.credentialReferenceAvailable(text(source, "consumer_credential_ref"))
      )
        throw new HeraldConsumerClientError("connection", "credential_reference_unavailable");
      const client = sourceClient(source);
      const config = consumer(source)!;
      // Herald v3 has no v2-style endpoint inspect route. The authenticated
      // queue probe and public assertion-key discovery are the v3 readiness
      // boundary; both are non-consuming and require the endpoint credential.
      if (typeof client.inspectV3 === "function" && typeof client.assertionKeysV3 === "function") {
        v3Keys = await client.assertionKeysV3();
        v3Inspection = await client.inspectV3();
        if (!Number.isSafeInteger(v3Inspection.queueDepth) || v3Inspection.queueDepth < 0)
          throw new HeraldConsumerClientError("invalid", "v3_queue_depth_invalid");
        if (!/^(?:0|[1-9][0-9]{0,19})$/u.test(v3Inspection.leaseEpoch))
          throw new HeraldConsumerClientError("invalid", "v3_lease_epoch_invalid");
        validateHeraldAssertionKeySet(v3Keys, config);
        if (
          v3Keys.serviceInstanceId !== config.pinnedServiceInstanceId ||
          (v3Keys.audience !== undefined && v3Keys.audience !== config.pinnedAudience)
        )
          throw new HeraldConsumerClientError("stale", "configured_identity_mismatch");
        if (v3Inspection.items.some((item) => !genericV3ItemIsBound(options.db, source, item)))
          throw new HeraldConsumerClientError("stale", "v3_authorization_context_mismatch");
      } else {
        // Kept for independently tested legacy worker adapters. Production
        // generic source clients always expose the v3 methods above.
        inspection = await client.inspect();
        keys = await client.assertionKeys();
        if (!requiredHeraldCapabilitiesReady(inspection.capabilities))
          throw new HeraldConsumerClientError("stale", "required_capability_missing");
        validateHeraldAssertionKeySet(keys, config);
        if (
          inspection.customerId !== text(source, "customer_id") ||
          inspection.endpointName !== text(source, "endpoint_name") ||
          inspection.incarnation !== text(source, "endpoint_incarnation") ||
          keys.serviceInstanceId !== config.pinnedServiceInstanceId ||
          keys.audience !== config.pinnedAudience ||
          keys.ringRevision !== config.pinnedRingRevision ||
          inspection.lifecycle !== "active"
        )
          throw new HeraldConsumerClientError("stale", "configured_identity_mismatch");
      }
      state = "passed";
      diagnostic = "";
    } catch (error) {
      state =
        error instanceof HeraldConsumerClientError && error.kind === "stale" ? "stale" : "failed";
      diagnostic =
        error instanceof HeraldConsumerClientError ? `check_${error.kind}` : "check_failed";
    }
    const current = sourceOrThrow(options.db, sourceId, options.localHostId);
    if (numberValue(current, "revision") === revision) {
      transact(options.db, () => {
        options.db
          .prepare(
            `INSERT INTO workflow_herald_source_checks (source_id, source_revision, state, observed_at, service_instance_id, audience, ring_revision, queue_depth, dlq_depth, capabilities_json, diagnostic)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(source_id) DO UPDATE SET source_revision = excluded.source_revision, state = excluded.state, observed_at = excluded.observed_at, service_instance_id = excluded.service_instance_id, audience = excluded.audience, ring_revision = excluded.ring_revision, queue_depth = excluded.queue_depth, dlq_depth = excluded.dlq_depth, capabilities_json = excluded.capabilities_json, diagnostic = excluded.diagnostic`,
          )
          .run(
            sourceId,
            revision,
            state,
            at,
            v3Keys?.serviceInstanceId ?? keys?.serviceInstanceId ?? null,
            v3Keys?.audience ?? keys?.audience ?? null,
            v3Keys?.ringRevision ?? keys?.ringRevision ?? null,
            v3Inspection?.queueDepth ?? inspection?.queueDepth ?? null,
            inspection?.dlqDepth ?? null,
            JSON.stringify(
              v3Inspection
                ? { inspect: true, poll: true, lease: true, settle: true, heartbeat: true }
                : (inspection?.capabilities ?? {}),
            ),
            diagnostic || null,
          );
      });
    }
    return read(sourceId);
  };

  const setStatus = (
    sourceId: string,
    request: SetWorkflowHeraldSourceStatusRequest,
  ): WorkflowHeraldSourceResponse => {
    options.assertLocalWritable("Change Herald workflow source reception");
    if (!durableWritable())
      throw new WorkflowHeraldManagementError(
        "source_not_ready",
        "The local daemon database is not writable for durable reception state.",
      );
    const source = sourceOrThrow(options.db, sourceId, options.localHostId);
    expectedSource(source, request.expectedSourceRevision);
    // Reception toggles do not change the immutable source/release contract. Keep
    // the successful transport check current while retaining its published revision.
    const preserveGenericCheck = genericBindingIsValid(options.db, source);
    if (
      request.status === "active" &&
      readiness(
        options.db,
        options.localHostId,
        source,
        activeRoute(options.db, sourceId),
        checkRow(options.db, sourceId),
        now(),
        options.runtimeContextAvailable,
        durableWritable,
      ) !== "ready"
    )
      throw new WorkflowHeraldManagementError(
        "source_not_ready",
        "The source must pass a current connection check and have an active workflow binding before it can receive events.",
      );
    transact(options.db, () => {
      const result = options.db
        .prepare(
          "UPDATE workflow_herald_sources SET status = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND host_id = ? AND revision = ?",
        )
        .run(
          request.status,
          now(),
          sourceId,
          options.localHostId,
          request.expectedSourceRevision,
        ) as { changes?: number };
      if (!Number(result?.changes ?? 0))
        throw new WorkflowHeraldManagementError(
          "source_revision_conflict",
          "The Herald source changed; reload before continuing.",
        );
      if (preserveGenericCheck)
        options.db
          .prepare(
            "UPDATE workflow_herald_source_checks SET source_revision = ? WHERE source_id = ? AND source_revision = ? AND state = 'passed'",
          )
          .run(request.expectedSourceRevision + 1, sourceId, request.expectedSourceRevision);
      options.recordAudit?.({
        action: `workflow-herald.${request.status}`,
        actorKind: "user",
        actorId: "control",
        sourceItemId: sourceId,
        sourceRevisionId: String(request.expectedSourceRevision),
        outcome: "succeeded",
        detail: { status: request.status },
      });
    });
    return read(sourceId);
  };

  const bind = (
    sourceId: string,
    request: BindWorkflowHeraldSourceRequest,
  ): BindWorkflowHeraldSourceResponse => {
    options.assertLocalWritable("Bind Herald workflow source");
    const source = sourceOrThrow(options.db, sourceId, options.localHostId);
    expectedSource(source, request.expectedSourceRevision);
    const workflow = options.db
      .prepare(
        "SELECT r.id, r.active_version, v.digest, v.executable_json FROM workflow_records r JOIN workflow_versions v ON v.workflow_id = r.id AND v.version = r.active_version WHERE r.id = ? AND r.active_version = ?",
      )
      .get(request.workflowId, request.workflowVersion) as SourceRow | undefined;
    if (!workflow)
      throw new WorkflowHeraldManagementError(
        "workflow_version_unknown",
        "The selected workflow version is not active.",
        409,
      );
    const executable = JSON.parse(
      text(workflow, "executable_json"),
    ) as WorkflowAuthoredExecutableDocument;
    if (executable.documentSchemaVersion !== 2)
      throw new WorkflowHeraldManagementError(
        "unsupported_trigger",
        "Herald external starts require schema-v2 workflows.",
      );
    const trigger = executable.triggers.find(
      (candidate) => candidate.kind === "external_event" && candidate.id === request.triggerId,
    );
    if (
      !trigger ||
      trigger.kind !== "external_event" ||
      !hasValidGenericTriggerMapping(executable, trigger)
    )
      throw new WorkflowHeraldManagementError(
        "unsupported_trigger",
        "The selected workflow trigger is not a valid published external event contract.",
      );
    const inputById = new Map(executable.inputs.map((input) => [input.id, input]));
    const normalizeMapping = (mapping: readonly WorkflowExternalEventInputBinding[]) =>
      trigger.inputBindings.map((binding) =>
        mapping.find((candidate) => candidate.fieldId === binding.fieldId),
      );
    const requestedMapping = normalizeMapping(request.inputMapping);
    const triggerMapping = normalizeMapping(trigger.inputBindings);
    if (
      request.inputMapping.length !== trigger.inputBindings.length ||
      requestedMapping.some((binding) => !binding) ||
      triggerMapping.some((binding) => !binding) ||
      requestedMapping.some(
        (binding, index) =>
          !binding ||
          !triggerMapping[index] ||
          binding.inputId !== triggerMapping[index]!.inputId ||
          !inputById.has(binding.inputId),
      )
    )
      throw new WorkflowHeraldManagementError(
        "unsupported_trigger",
        "The activated trigger mapping must match the typed event fields exactly.",
      );
    if (trigger.integrationId !== text(source, "integration_id"))
      throw new WorkflowHeraldManagementError(
        "unsupported_trigger",
        "The activated trigger integration does not match the selected Herald source.",
      );
    if (
      !runtimeProfileReady(options.db, trigger, options.localHostId) ||
      !runtimeContextReady(
        options.db,
        source,
        trigger.runtimePolicy.context,
        options.localHostId,
        options.runtimeContextAvailable,
      )
    )
      throw new WorkflowHeraldManagementError(
        "source_not_ready",
        "The selected workflow runtime profile or context is unavailable on this host.",
      );
    let bindingId = "";
    let bindingRevision = 0;
    transact(options.db, () => {
      const currentSource = sourceOrThrow(options.db, sourceId, options.localHostId);
      expectedSource(currentSource, request.expectedSourceRevision);
      const conflict = options.db
        .prepare(
          "SELECT source_id FROM workflow_herald_route_bindings WHERE workflow_id = ? AND trigger_id = ? AND status = 'active' AND source_id != ?",
        )
        .get(request.workflowId, request.triggerId, sourceId) as SourceRow | undefined;
      if (conflict)
        throw new WorkflowHeraldManagementError(
          "binding_conflict",
          "This workflow trigger is already associated with another source.",
        );
      const nextRevision = options.db
        .prepare(
          "SELECT COALESCE(MAX(binding_revision), 0) + 1 AS next_revision FROM workflow_herald_route_bindings WHERE source_id = ?",
        )
        .get(sourceId) as SourceRow;
      bindingRevision = numberValue(nextRevision, "next_revision");
      bindingId = `workflow-herald-binding-${stableId(canonicalWorkflowJson({ sourceId, workflowId: request.workflowId, version: request.workflowVersion, triggerId: request.triggerId, bindingRevision }))}`;
      options.db
        .prepare(
          "UPDATE workflow_herald_route_bindings SET status = 'superseded', updated_at = ? WHERE source_id = ? AND status = 'active'",
        )
        .run(now(), sourceId);
      options.db
        .prepare(
          `INSERT INTO workflow_herald_route_bindings (id, source_id, workflow_id, workflow_version, workflow_digest, trigger_id, trigger_json, event_capability_id, event_contract_version, integration_id, input_mapping_json, input_mapping_digest, runtime_profile_id, runtime_profile_version, runtime_context_json, ingress_definition_id, ingress_definition_version, ingress_binding_digest, binding_revision, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          bindingId,
          sourceId,
          request.workflowId,
          request.workflowVersion,
          text(workflow, "digest"),
          request.triggerId,
          canonicalWorkflowJson(trigger),
          (trigger.eventContract as { capabilityId: string }).capabilityId,
          trigger.eventContract.version,
          text(currentSource, "integration_id"),
          canonicalWorkflowJson(trigger.inputBindings),
          sha256(trigger.inputBindings),
          trigger.runtimePolicy.profile.id,
          trigger.runtimePolicy.profile.version,
          canonicalWorkflowJson(trigger.runtimePolicy.context),
          text(currentSource, "integration_definition_id"),
          numberValue(currentSource, "integration_definition_version"),
          text(currentSource, "authorization_binding_digest"),
          bindingRevision,
          "active",
          now(),
          now(),
        );
      options.recordAudit?.({
        action: "workflow-herald.bind",
        actorKind: "user",
        actorId: "control",
        sourceItemId: sourceId,
        sourceRevisionId: String(request.expectedSourceRevision),
        outcome: "succeeded",
        detail: {
          workflowId: request.workflowId,
          workflowVersion: request.workflowVersion,
          triggerId: request.triggerId,
          bindingRevision,
        },
      });
    });
    return {
      source: detail(
        options.db,
        sourceOrThrow(options.db, sourceId, options.localHostId),
        options.localHostId,
        now(),
        options.runtimeContextAvailable,
        durableWritable,
      ),
      bindingId,
    };
  };

  return { list, read, bootstrap, updateConfig, check, setStatus, bind };
}

export type WorkflowHeraldManagementService = ReturnType<
  typeof createWorkflowHeraldManagementService
>;
