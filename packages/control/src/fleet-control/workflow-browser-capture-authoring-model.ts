import { canonicalWorkflowJson } from "@agent-canvas/shared";
import type {
  WorkflowAuthoringStep,
  WorkflowDataBinding,
  WorkflowDraftMutation,
  WorkflowExecutableDocument,
  WorkflowPortDefinition,
} from "@agent-canvas/shared";
import type { WorkflowBrowserTargetCatalogEntryV1 } from "../data/client-workflow-browser-targets";

const stringSchema = { type: "string" } as const;
const digestSchema = stringSchema;
const artifactSchema = {
  type: "object",
  properties: {
    name: stringSchema,
    mediaType: stringSchema,
    bytes: { type: "integer" },
    digest: digestSchema,
    width: { type: "integer" },
    height: { type: "integer" },
  },
  required: ["name", "mediaType", "bytes", "digest", "width", "height"],
  additionalProperties: false,
} as const;

/**
 * Exact browser.capture@1 output port schema. A parity test pins this authoring
 * projection to the installed daemon contract so UI-created steps cannot look
 * valid while failing the scheduler's exact-port preflight.
 */
export const browserEvidenceReceiptV1Schema = {
  type: "object",
  properties: {
    version: { const: 1 },
    implementationDigest: digestSchema,
    adapter: {
      type: "object",
      properties: {
        id: { const: "playwright.chromium.loopback" },
        version: { const: 1 },
        library: { const: "playwright-core" },
        libraryVersion: stringSchema,
        packageDigest: digestSchema,
        executionIsolation: { const: "daemon_private_read_only_stage" },
        replacementProtected: { const: true },
        protectionScope: { const: "untrusted_workflow_and_browser_process" },
      },
      required: [
        "id",
        "version",
        "library",
        "libraryVersion",
        "packageDigest",
        "executionIsolation",
        "replacementProtected",
        "protectionScope",
      ],
      additionalProperties: false,
    },
    engine: {
      type: "object",
      properties: {
        name: { const: "chromium" },
        browserVersion: stringSchema,
        executablePath: stringSchema,
        executableDigest: digestSchema,
        runtimeDigest: digestSchema,
        trustBoundary: { const: "daemon_private_staged_copy" },
        replacementProtected: { const: true },
        protectionScope: { const: "untrusted_workflow_and_browser_process" },
      },
      required: [
        "name",
        "browserVersion",
        "executablePath",
        "executableDigest",
        "runtimeDigest",
        "trustBoundary",
        "replacementProtected",
        "protectionScope",
      ],
      additionalProperties: false,
    },
    target: {
      type: "object",
      properties: {
        bindingId: stringSchema,
        url: stringSchema,
        finalUrl: stringSchema,
        targetDigest: digestSchema,
        sourceDigest: digestSchema,
        policy: { const: "loopback_only" },
      },
      required: ["bindingId", "url", "finalUrl", "targetDigest", "sourceDigest", "policy"],
      additionalProperties: false,
    },
    page: {
      type: "object",
      properties: {
        title: stringSchema,
        markerSelector: stringSchema,
        expectedMarkerDigest: digestSchema,
        observedMarkerDigest: digestSchema,
        contentDigest: digestSchema,
      },
      required: [
        "title",
        "markerSelector",
        "expectedMarkerDigest",
        "observedMarkerDigest",
        "contentDigest",
      ],
      additionalProperties: false,
    },
    network: {
      type: "object",
      properties: {
        scope: { const: "browser_context_http_and_websocket" },
        documentPolicy: { const: "single_self_contained_main_document" },
        externalNetworkAllowed: { const: false },
        processNetworkSandboxed: { const: false },
        browserBackgroundControls: { const: "best_effort_chromium_flags" },
        serviceWorkersBlocked: { const: true },
        deniedRequestCount: { type: "integer" },
        deniedUnsafeMethodCount: { type: "integer" },
        deniedCrossOriginCount: { type: "integer" },
        deniedWebSocketCount: { type: "integer" },
        deniedSubresourceCount: { type: "integer" },
        deniedOrigins: { type: "array", items: stringSchema },
      },
      required: [
        "scope",
        "documentPolicy",
        "externalNetworkAllowed",
        "processNetworkSandboxed",
        "browserBackgroundControls",
        "serviceWorkersBlocked",
        "deniedRequestCount",
        "deniedUnsafeMethodCount",
        "deniedCrossOriginCount",
        "deniedWebSocketCount",
        "deniedSubresourceCount",
        "deniedOrigins",
      ],
      additionalProperties: false,
    },
    timing: {
      type: "object",
      properties: {
        startedAt: stringSchema,
        capturedAt: stringSchema,
        completedAt: stringSchema,
        durationMs: { type: "integer" },
      },
      required: ["startedAt", "capturedAt", "completedAt", "durationMs"],
      additionalProperties: false,
    },
    bounds: {
      type: "object",
      properties: {
        timeoutMs: { type: "integer" },
        maxPageContentBytes: { type: "integer" },
        maxScreenshotBytes: { type: "integer" },
        maxVideoSourceBytes: { type: "integer" },
        maxVideoBytes: { type: "integer" },
        videoDurationMs: { type: "integer" },
        videoFramesPerSecond: { type: "integer" },
      },
      required: [
        "timeoutMs",
        "maxPageContentBytes",
        "maxScreenshotBytes",
        "maxVideoSourceBytes",
        "maxVideoBytes",
        "videoDurationMs",
        "videoFramesPerSecond",
      ],
      additionalProperties: false,
    },
    screenshot: artifactSchema,
    video: {
      ...artifactSchema,
      properties: {
        ...artifactSchema.properties,
        durationMs: { type: "integer" },
        framesPerSecond: { type: "integer" },
        encoderVersion: stringSchema,
        encoderExecutableDigest: digestSchema,
        encoderRuntimeDigest: digestSchema,
        encoderTrustBoundary: {
          const: "daemon_private_staged_executable_with_trusted_host_dynamic_libraries",
        },
        encoderReplacementProtected: { const: false },
      },
      required: [
        ...artifactSchema.required,
        "durationMs",
        "framesPerSecond",
        "encoderVersion",
        "encoderExecutableDigest",
        "encoderRuntimeDigest",
        "encoderTrustBoundary",
        "encoderReplacementProtected",
      ],
    },
    applicability: {
      type: "object",
      properties: {
        kind: { const: "context_revision" },
        contextId: stringSchema,
        revisionId: stringSchema,
      },
      required: ["kind", "contextId", "revisionId"],
      additionalProperties: false,
    },
    cleanup: {
      type: "object",
      properties: {
        freshProfile: { const: true },
        ephemeralHome: { const: true },
        completed: { const: true },
      },
      required: ["freshProfile", "ephemeralHome", "completed"],
      additionalProperties: false,
    },
  },
  required: [
    "version",
    "implementationDigest",
    "adapter",
    "engine",
    "target",
    "page",
    "network",
    "timing",
    "bounds",
    "screenshot",
    "applicability",
    "cleanup",
  ],
  additionalProperties: false,
} as const;

export const browserCaptureInputPorts = [
  { id: "targetId", schema: stringSchema, required: true },
  { id: "captureVideo", schema: { type: "boolean" }, required: false },
] as const satisfies readonly WorkflowPortDefinition[];

export const browserCaptureOutputPorts = [
  { id: "browserEvidence", schema: browserEvidenceReceiptV1Schema, required: true },
] as const satisfies readonly WorkflowPortDefinition[];

export function isBrowserCaptureStep(
  step: WorkflowAuthoringStep | undefined,
): step is Extract<WorkflowAuthoringStep, { kind: "action" }> {
  return (
    step?.kind === "action" &&
    step.capability.capabilityId === "browser.capture" &&
    step.capability.version === 1
  );
}

export function browserCaptureWorkflowInputs(executable: WorkflowExecutableDocument) {
  return executable.inputs.filter(
    (port) =>
      port.required === true &&
      canonicalWorkflowJson(port.schema) === canonicalWorkflowJson(stringSchema),
  );
}

export function createBrowserCaptureStep(input: {
  id: string;
  target: WorkflowBrowserTargetCatalogEntryV1;
  existing?: Extract<WorkflowAuthoringStep, { kind: "action" }>;
}): Extract<WorkflowAuthoringStep, { kind: "action" }> {
  const common = input.existing;
  return {
    id: common?.id ?? input.id,
    kind: "action",
    title: common?.title ?? `Capture ${input.target.targetId}`,
    capability: { capabilityId: "browser.capture", version: 1 },
    dependsOn: common?.dependsOn ?? [],
    dependencyJoin: "all",
    inputPorts: browserCaptureInputPorts.map((port) =>
      port.id === "targetId"
        ? { ...port, title: `Target · ${input.target.targetId}` }
        : { ...port },
    ),
    outputPorts: browserCaptureOutputPorts.map((port) => ({ ...port })),
    ...(common?.condition ? { condition: common.condition } : {}),
  };
}

export function browserCaptureAuthoringMutations(input: {
  executable: WorkflowExecutableDocument;
  target: WorkflowBrowserTargetCatalogEntryV1;
  workflowInputId: string;
  stepId: string;
  bindingId: string;
  existing?: Extract<WorkflowAuthoringStep, { kind: "action" }>;
}): WorkflowDraftMutation[] {
  if (input.target.availability !== "context_available") {
    throw new Error("Choose an available browser target.");
  }
  const workflowInput = browserCaptureWorkflowInputs(input.executable).find(
    (port) => port.id === input.workflowInputId,
  );
  if (!workflowInput) {
    throw new Error("Choose a workflow string input for the target id.");
  }
  const step = createBrowserCaptureStep({
    id: input.stepId,
    target: input.target,
    existing: input.existing,
  });
  const currentBindings = input.executable.dataBindings.filter(
    (binding) =>
      binding.target.kind === "step_input" &&
      binding.target.stepId === step.id &&
      binding.target.inputId === "targetId",
  );
  const desiredBinding: WorkflowDataBinding = {
    id: currentBindings[0]?.id ?? input.bindingId,
    source: { kind: "workflow_input", inputId: workflowInput.id },
    target: { kind: "step_input", stepId: step.id, inputId: "targetId" },
  };
  const bindingAlreadyMatches =
    currentBindings.length === 1 &&
    canonicalWorkflowJson(currentBindings[0]) === canonicalWorkflowJson(desiredBinding);
  const retryPolicyMutation: WorkflowDraftMutation[] =
    (input.executable.policies.defaultRetry?.maxAttempts ?? 1) > 1
      ? [
          {
            type: "replace_policies",
            policies: {
              ...input.executable.policies,
              defaultRetry: {
                maxAttempts: 1,
                backoffMs: input.executable.policies.defaultRetry?.backoffMs ?? 0,
              },
            },
          },
        ]
      : [];

  return [
    input.existing
      ? { type: "replace_step", stepId: input.existing.id, step }
      : { type: "add_step", step },
    ...(bindingAlreadyMatches
      ? []
      : [
          ...currentBindings.map(
            (binding): WorkflowDraftMutation => ({
              type: "disconnect_binding",
              bindingId: binding.id,
            }),
          ),
          { type: "connect_binding", binding: desiredBinding } as WorkflowDraftMutation,
        ]),
    ...retryPolicyMutation,
  ];
}
