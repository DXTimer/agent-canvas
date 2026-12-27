import { z } from "zod";
import type { WorkflowActor } from "./workflow-authoring";
import type { WorkflowPrimitiveDeployment } from "./workflow-primitives-deployment";
import { workflowPrimitiveDeploymentRequestSchema } from "./workflow-primitives-deployment";
import { startWorkflowExecutionRequestSchema } from "./schemas/workflow-execution";
import { workflowTriggerSetupSchema } from "./workflow-trigger-setup";

export const WORKFLOW_PRIMITIVES_SCHEMA_VERSION = 5 as const;
export const WORKFLOW_PRIMITIVES_PUBLIC_ACTIVATION_SUPPORTED = true;
export const WORKFLOW_PRIMITIVES_CAPABILITIES = {
  documentSchemaVersion: 5,
  activationSupported: WORKFLOW_PRIMITIVES_PUBLIC_ACTIVATION_SUPPORTED,
  runtimes: ["bun", "node", "python3", "bash", "sh", "executable"],
  executionModes: ["host", "container"],
  stateScopes: ["run", "workflow"],
  stateOperations: ["state.read", "state.list", "state.history", "state.commit"],
  scriptOperations: [
    "context",
    "state.read",
    "state.list",
    "state.history",
    "state.commit",
    "event.deliver",
    "script.publish",
    "artifact.publish",
    "artifact.list",
    "artifact.read",
    "approval.publish",
  ],
  commitSemantics:
    "Expected revisions and an idempotency key are required. Writes, emitted events, and consumed-event acknowledgements share one transaction.",
  scriptInputs:
    "JSON on stdin. Write one JSON object to WORKFLOW_OUTPUT_PATH; stdout and stderr are separate logs. Store large documents as immutable artifacts.",
  schedules: ["interval", "once"],
  pollingProtocol:
    "A polling script receives its authored inputs plus engine-owned workflow (workflowId, scheduleId, attempt, dueAt, enabledAt) and workflow-owned state records. workflow.enabledAt is the persisted actual first enablement time, preserved across retries, restarts, version updates and pause/resume; it is null only for legacy schedules without that history. Initialize only-new-changes cursors from this boundary, not an authored date or the first poll's wall clock. Read pollingInputs for details. Return {commit:{writes:[],emit:[]}}. The worker adds its fenced idempotency identity and commits cursor writes and detected events atomically; empty results create no run.",
  handlerProtocol:
    "A pinned handler declares its configured eventsInputId array and workflowContext object input, and a workflowResult object output matching contracts.handlerResult. Declare every used state namespace in the handler and root. The coordinator atomically commits returned writes, artifact revisions, approval, and the batch receipt. workflowContext includes workflowId, runId, key, processedSequence, artifacts, and state. Handle the reserved workflow.state.changed event to refresh after audited state edits.",
  credentials:
    "Declare broker integrationId, field, and environmentVariable requirements on script steps or polling actions. Add bindingId only from discovery; omit it when setup is needed, never invent default. Unbound requirements block activation. Values are resolved per attempt. Credential use requires external_write authority with the integrationId in allowedIntegrationIds; no ambient host credentials are inherited.",
  scriptHelpers:
    "Use $WORKFLOW_CLI_PATH <operation> '<JSON>' in any language; JavaScript/TypeScript can import workflowPrimitive from ./workflow.mjs, and Python can import workflow_primitive from workflow. Call context first. Use exact scriptOperations names, including state.read and state.commit (not read or commit). state.read takes {address}; state.commit takes the stateCommit contract directly. Approved state reads return frozen revisions. To read an execution journal outside the approval snapshot, explicitly use state.read {address,view:'current'}. Helpers use an attempt-scoped filesystem bridge, including containers without networking.",
  admission: ["start_or_signal"],
  deployment:
    "Prepare the runtime selection, inputs, environments and event connections while authoring. Activate enables the prepared workflow in one action. There is no separate user deployment step. Preparation never starts the workflow; approval gates still require approval of the exact run snapshot.",
  controlSteps: ["script", "event_loop"],
  approvalSemantics:
    "Only a current, fully processed plan may be approved. Approval requires its exact revision and snapshot digest; subsequent events remain queued for the next run.",
  mutations: ["upgrade_document_schema", "add_step_v5", "replace_step_v5", "replace_primitives"],
} as const;

const id = z.string().trim().min(1).max(256);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const jsonSchema = z.record(z.string(), z.unknown());
export const workflowScriptAuthoritySchema = z
  .object({
    mode: z.enum(["read_only", "workspace_write", "external_write"]),
    allowedPaths: z.array(z.string().min(1)).max(100).optional(),
    allowedIntegrationIds: z.array(id).max(100).optional(),
  })
  .strict();
export const workflowStateAddressSchema = z
  .object({
    workflowId: id,
    scope: z.enum(["workflow", "run"]),
    runId: id.optional(),
    namespace: id,
    key: z.string().max(1024),
  })
  .strict()
  .refine((value) => (value.scope === "run") === Boolean(value.runId), {
    message: "Run state requires runId; workflow state must not specify runId.",
  });
export type WorkflowStateAddress = z.infer<typeof workflowStateAddressSchema>;
export const workflowStateDeclarationSchema = z
  .object({
    namespace: id,
    scope: z.enum(["workflow", "run"]),
    schema: jsonSchema,
  })
  .strict();
export type WorkflowStateDeclaration = z.infer<typeof workflowStateDeclarationSchema>;
export type WorkflowStateRecord = WorkflowStateAddress & {
  revision: number;
  value: unknown;
  digest: string;
  updatedAt: string;
};
export type WorkflowStateHistoryRecord = WorkflowStateRecord & {
  actor: WorkflowActor;
  executionId?: string;
  reason?: string;
  commitId: string;
};
export const workflowStateWriteSchema = z
  .object({
    address: workflowStateAddressSchema,
    expectedRevision: z.number().int().nonnegative(),
    value: z.unknown(),
  })
  .strict();
export const workflowPrimitiveEventSchema = z
  .object({
    workflowId: id,
    key: z.string().min(1).max(1024),
    eventId: id,
    type: id,
    payload: z.unknown(),
  })
  .strict();
export type WorkflowPrimitiveEvent = z.infer<typeof workflowPrimitiveEventSchema>;
export type WorkflowPrimitiveReceipt = WorkflowPrimitiveEvent & {
  sequence: number;
  runId?: string;
  acceptedAt: string;
  consumedAt?: string;
  diagnostic?: string;
};
export const workflowStateCommitSchema = z
  .object({
    workflowId: id,
    idempotencyKey: id,
    writes: z.array(workflowStateWriteSchema).max(100),
    emit: z.array(workflowPrimitiveEventSchema).max(100).default([]),
    acknowledge: z
      .object({ runId: id, fence: id, throughSequence: z.number().int().positive() })
      .strict()
      .optional(),
    reason: z.string().trim().max(4000).optional(),
  })
  .strict();
export type WorkflowStateCommit = z.infer<typeof workflowStateCommitSchema>;
export type WorkflowStateCommitResult = {
  commitId: string;
  records: WorkflowStateRecord[];
  events: WorkflowPrimitiveReceipt[];
};
export type WorkflowPrimitiveInstance = {
  runId: string;
  workflowId: string;
  workflowVersion: number;
  key: string;
  phase: "planning" | "executing" | "paused" | "succeeded" | "closed";
  processedSequence: number;
  handlerFence?: string;
  handlerLeaseUntil?: string;
  handlerThroughSequence?: number;
  snapshot?: WorkflowApprovalSnapshot;
  diagnostic?: string;
  createdAt: string;
};
export type WorkflowApprovalSnapshot = {
  inputs: Record<string, unknown>;
  states: Array<{ address: WorkflowStateAddress; revision: number }>;
  artifacts: Array<{ name: string; revision: number; digest: string }>;
  throughSequence: number;
};
export type WorkflowPrimitiveApproval = {
  id: string;
  runId: string;
  revision: number;
  status: "refreshing" | "open" | "approved" | "cancelled";
  question: string;
  snapshot: WorkflowApprovalSnapshot;
  snapshotDigest: string;
  decidedBy?: WorkflowActor;
  createdAt?: string;
  updatedAt?: string;
};
export type WorkflowArtifactRevision = {
  runId: string;
  name: string;
  revision: number;
  digest: string;
  mediaType: string;
  blobDigest: string;
  createdAt: string;
};

export const workflowScriptEnvironmentSchema = z
  .object({
    id,
    version: z.number().int().positive(),
    runtime: z.enum(["bun", "node", "python3", "bash", "sh", "executable"]),
    execution: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("host"), executable: z.string().min(1), version: id }).strict(),
      z
        .object({
          kind: z.literal("container"),
          image: z.string().regex(/@sha256:[a-f0-9]{64}$/),
          executable: z.string().min(1),
          engine: z.string().min(1).default("docker"),
        })
        .strict(),
    ]),
    dependencies: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("none") }).strict(),
      z
        .object({
          kind: z.literal("node"),
          packageJson: z.string().max(1_000_000),
          lockfile: z.string().max(5_000_000),
          manager: z.enum(["npm", "bun"]),
        })
        .strict(),
      z.object({ kind: z.literal("python"), requirements: z.string().max(1_000_000) }).strict(),
    ]),
    network: z.enum(["deny", "allow"]),
    timeoutMs: z
      .number()
      .int()
      .min(100)
      .max(24 * 60 * 60 * 1000),
    maxOutputBytes: z
      .number()
      .int()
      .min(1024)
      .max(64 * 1024 * 1024)
      .default(8 * 1024 * 1024),
  })
  .strict();
export type WorkflowScriptEnvironment = z.infer<typeof workflowScriptEnvironmentSchema>;
export const workflowScriptReferenceSchema = z.object({ id, digest }).strict();
export type WorkflowScriptReference = z.infer<typeof workflowScriptReferenceSchema>;
export const workflowScriptPublicationSchema = z
  .object({
    id: z.string().min(1).max(128),
    source: z.string().max(1024 * 1024),
    mediaType: z.string().max(256).default("text/plain"),
  })
  .strict();
/** References only. Secret values are resolved for the consuming attempt by the credential broker. */
export const workflowScriptCredentialSchema = z
  .object({
    integrationId: id,
    // Unbound requirements are valid authoring source, but never executable credentials.
    bindingId: id.optional(),
    field: id,
    environmentVariable: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,127}$/)
      .refine(
        (name) =>
          ![
            "HOME",
            "PATH",
            "LANG",
            "TZ",
            "NODE_OPTIONS",
            "BUN_OPTIONS",
            "PYTHONPATH",
            "PYTHONHOME",
            "BASH_ENV",
            "ENV",
            "SHELLOPTS",
            "CDPATH",
            "GLOBIGNORE",
            "IFS",
          ].includes(name) && !/^(WORKFLOW_|LD_|DYLD_)/.test(name),
        "Credential variables cannot override the execution environment.",
      ),
  })
  .strict();
export type WorkflowScriptCredential = z.infer<typeof workflowScriptCredentialSchema>;
export const workflowScheduleSchema = z
  .object({
    id,
    timing: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("interval"),
          everyMs: z.number().int().min(1000),
          firstAt: z.string().datetime(),
        })
        .strict(),
      z.object({ kind: z.literal("once"), at: z.string().datetime() }).strict(),
    ]),
    action: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("event"), event: workflowPrimitiveEventSchema }).strict(),
      z
        .object({
          kind: z.literal("script"),
          script: workflowScriptReferenceSchema,
          environment: z.object({ id, version: z.number().int().positive() }).strict(),
          authority: workflowScriptAuthoritySchema.optional(),
          credentials: z.array(workflowScriptCredentialSchema).max(32).optional(),
          inputs: z.record(z.string(), z.unknown()),
        })
        .strict(),
    ]),
  })
  .strict();
export type WorkflowSchedule = z.infer<typeof workflowScheduleSchema>;
export const workflowPrimitiveDeclarationsSchema = z
  .object({
    runtime: startWorkflowExecutionRequestSchema.pick({ execution: true, inputs: true }).optional(),
    state: z.array(workflowStateDeclarationSchema).max(100),
    events: z.array(z.object({ type: id, schema: jsonSchema }).strict()).max(100),
    schedules: z.array(workflowScheduleSchema).max(100),
    webhooks: z
      .array(
        z
          .object({ triggerId: id, eventType: id, setup: workflowTriggerSetupSchema.optional() })
          .strict(),
      )
      .max(100)
      .optional(),
    admission: z
      .object({
        kind: z.literal("start_or_signal"),
        entityKey: z
          .discriminatedUnion("kind", [
            z.object({ kind: z.literal("supplied") }).strict(),
            z.object({ kind: z.literal("literal"), value: id }).strict(),
            z
              .object({ kind: z.literal("payload_path"), path: z.array(id).min(1).max(20) })
              .strict(),
          ])
          .optional(),
        maxPendingEvents: z.number().int().min(1).max(100_000).default(10_000),
      })
      .strict(),
  })
  .strict();
export type WorkflowPrimitiveDeclarations = z.infer<typeof workflowPrimitiveDeclarationsSchema>;
export const workflowPrimitiveHandlerResultSchema = z
  .object({
    writes: z.array(workflowStateWriteSchema).max(100).default([]),
    emit: z.array(workflowPrimitiveEventSchema).max(100).default([]),
    artifacts: z
      .array(
        z
          .object({
            name: z.string().min(1).max(256),
            expectedRevision: z.number().int().nonnegative(),
            content: z.string().max(8 * 1024 * 1024),
            mediaType: z.string().min(1).max(256),
          })
          .strict(),
      )
      .max(100)
      .default([]),
    approval: z
      .object({
        question: z.string().min(1),
        inputs: z.record(z.string(), z.unknown()),
        states: z.array(
          z
            .object({ address: workflowStateAddressSchema, revision: z.number().int().positive() })
            .strict(),
        ),
      })
      .strict()
      .optional(),
    continueWith: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export function workflowPrimitiveDiscovery() {
  return {
    ...WORKFLOW_PRIMITIVES_CAPABILITIES,
    contracts: {
      declarations: z.toJSONSchema(workflowPrimitiveDeclarationsSchema),
      stateCommit: z.toJSONSchema(workflowStateCommitSchema),
      event: z.toJSONSchema(workflowPrimitiveEventSchema),
      environment: z.toJSONSchema(workflowScriptEnvironmentSchema),
      scriptReference: z.toJSONSchema(workflowScriptReferenceSchema),
      scriptPublication: z.toJSONSchema(workflowScriptPublicationSchema),
      scriptCredential: z.toJSONSchema(workflowScriptCredentialSchema),
      handlerResult: z.toJSONSchema(workflowPrimitiveHandlerResultSchema),
      deployment: z.toJSONSchema(workflowPrimitiveDeploymentRequestSchema),
    },
  };
}
export function workflowPrimitiveEntityKey(
  declarations: WorkflowPrimitiveDeclarations,
  payload: unknown,
  supplied?: string,
): string {
  const rule = declarations.admission.entityKey;
  let value: unknown = supplied;
  if (rule?.kind === "literal") value = rule.value;
  if (rule?.kind === "payload_path") {
    value = payload;
    for (const segment of rule.path) {
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        !Object.hasOwn(value, segment)
      )
        throw new Error(`Entity key field ${rule.path.join(".")} is missing.`);
      value = (value as Record<string, unknown>)[segment];
    }
  }
  if (typeof value !== "string" || !value.trim() || value.length > 1024)
    throw new Error("Entity key must be a nonempty string of at most 1024 characters.");
  return value;
}
export type WorkflowPrimitiveInspection = {
  workflowId: string;
  deployments?: WorkflowPrimitiveDeployment[];
  environments: Array<{
    id: string;
    version: number;
    profile?: WorkflowScriptEnvironment;
    digest?: string;
    status: "ready" | "unprepared" | "blocked";
    diagnostic?: string;
  }>;
  scripts: Array<{
    id: string;
    runId?: string;
    stepId?: string;
    state: string;
    scriptDigest: string;
    environmentDigest: string;
    processIdentity?: unknown;
    result?: unknown;
    logs: Array<{ stream: string; ordinal: number; blobDigest: string; sizeBytes: number }>;
  }>;
  state: WorkflowStateRecord[];
  schedules: Array<{
    id: string;
    enabled: number;
    next_at: string;
    fence: string | null;
    definition_json: string;
    attempt_status?: string | null;
    attempt_result_json?: string | null;
  }>;
  instances: Array<
    WorkflowPrimitiveInstance & {
      inbox: WorkflowPrimitiveReceipt[];
      backlog: WorkflowPrimitiveReceipt[];
      approval?: WorkflowPrimitiveApproval;
      artifacts: WorkflowArtifactRevision[];
      handlers: Array<{
        fence: string;
        status: string;
        execution_ids_json: string;
        started_at: string;
      }>;
    }
  >;
};
