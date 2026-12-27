import type {
  WorkflowActionCapabilityDefinition,
  WorkflowEvidenceApplicability,
  WorkflowResolvedActionSnapshot,
} from "@agent-canvas/shared";

export const BROWSER_CAPTURE_ADAPTER_ID = "playwright.chromium.loopback";
export const BROWSER_CAPTURE_ADAPTER_VERSION = 1;

export type BrowserCaptureRequestV1 = {
  targetId: string;
  captureVideo?: boolean;
};

export type BrowserCaptureTargetV1 = {
  bindingId: string;
  contextId: string;
  contextRevisionId: string;
  url: string;
  marker: {
    selector: string;
    expectedText: string;
  };
  sourceDigest: string;
};

export type BrowserCaptureImplementationV1 = {
  version: 1;
  adapter: {
    id: typeof BROWSER_CAPTURE_ADAPTER_ID;
    version: typeof BROWSER_CAPTURE_ADAPTER_VERSION;
    library: "playwright-core";
    libraryVersion: string;
    packageDigest: string;
    executionIsolation: "daemon_private_read_only_stage";
    replacementProtected: true;
    protectionScope: "untrusted_workflow_and_browser_process";
  };
  engine: {
    name: "chromium";
    browserVersion: string;
    executablePath: string;
    executableDigest: string;
    runtimeDigest: string;
    trustBoundary: "daemon_private_staged_copy";
    replacementProtected: true;
    protectionScope: "untrusted_workflow_and_browser_process";
  };
  encoder?: {
    name: "ffmpeg";
    version: string;
    executablePath: string;
    executableDigest: string;
    runtimeDigest: string;
    trustBoundary: "daemon_private_staged_executable_with_trusted_host_dynamic_libraries";
    replacementProtected: false;
    protectionScope: "staged_executable_only";
  };
  target: BrowserCaptureTargetV1 & { digest: string };
  digest: string;
};

export type BrowserResolvedActionSnapshotV1 = WorkflowResolvedActionSnapshot & {
  browserCapture: BrowserCaptureImplementationV1;
};

export type BrowserCaptureArtifactReceiptV1 = {
  name: string;
  mediaType: string;
  bytes: number;
  digest: string;
  width: number;
  height: number;
};

export type BrowserEvidenceReceiptV1 = {
  version: 1;
  implementationDigest: string;
  adapter: {
    id: typeof BROWSER_CAPTURE_ADAPTER_ID;
    version: typeof BROWSER_CAPTURE_ADAPTER_VERSION;
    library: "playwright-core";
    libraryVersion: string;
    packageDigest: string;
    executionIsolation: "daemon_private_read_only_stage";
    replacementProtected: true;
    protectionScope: "untrusted_workflow_and_browser_process";
  };
  engine: {
    name: "chromium";
    browserVersion: string;
    executablePath: string;
    executableDigest: string;
    runtimeDigest: string;
    trustBoundary: "daemon_private_staged_copy";
    replacementProtected: true;
    protectionScope: "untrusted_workflow_and_browser_process";
  };
  target: {
    bindingId: string;
    url: string;
    finalUrl: string;
    targetDigest: string;
    sourceDigest: string;
    policy: "loopback_only";
  };
  page: {
    title: string;
    markerSelector: string;
    expectedMarkerDigest: string;
    observedMarkerDigest: string;
    contentDigest: string;
  };
  network: {
    scope: "browser_context_http_and_websocket";
    documentPolicy: "single_self_contained_main_document";
    externalNetworkAllowed: false;
    processNetworkSandboxed: false;
    browserBackgroundControls: "best_effort_chromium_flags";
    serviceWorkersBlocked: true;
    deniedRequestCount: number;
    deniedUnsafeMethodCount: number;
    deniedCrossOriginCount: number;
    deniedWebSocketCount: number;
    deniedSubresourceCount: number;
    deniedOrigins: readonly string[];
  };
  timing: {
    startedAt: string;
    capturedAt: string;
    completedAt: string;
    durationMs: number;
  };
  bounds: {
    timeoutMs: number;
    maxPageContentBytes: number;
    maxScreenshotBytes: number;
    maxVideoSourceBytes: number;
    maxVideoBytes: number;
    videoDurationMs: number;
    videoFramesPerSecond: number;
  };
  screenshot: BrowserCaptureArtifactReceiptV1;
  video?: BrowserCaptureArtifactReceiptV1 & {
    durationMs: number;
    framesPerSecond: number;
    encoderVersion: string;
    encoderExecutableDigest: string;
    encoderRuntimeDigest: string;
    encoderTrustBoundary: "daemon_private_staged_executable_with_trusted_host_dynamic_libraries";
    encoderReplacementProtected: false;
  };
  applicability: Extract<WorkflowEvidenceApplicability, { kind: "context_revision" }>;
  cleanup: {
    freshProfile: true;
    ephemeralHome: true;
    completed: true;
  };
};

const stringSchema = { type: "string" } as const;
// The shared workflow JSON-schema validator intentionally supports a closed subset and does not
// implement `pattern`; digest shape is enforced by the trusted adapter/action boundary.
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

export const BROWSER_CAPTURE_REQUEST_V1_SCHEMA = {
  type: "object",
  properties: {
    targetId: stringSchema,
    captureVideo: { type: "boolean" },
  },
  required: ["targetId"],
  additionalProperties: false,
} as const;

export const BROWSER_EVIDENCE_RECEIPT_V1_SCHEMA = {
  type: "object",
  properties: {
    version: { const: 1 },
    implementationDigest: digestSchema,
    adapter: {
      type: "object",
      properties: {
        id: { const: BROWSER_CAPTURE_ADAPTER_ID },
        version: { const: BROWSER_CAPTURE_ADAPTER_VERSION },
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

export const BROWSER_CAPTURE_CAPABILITY: WorkflowActionCapabilityDefinition = {
  capabilityId: "browser.capture",
  version: 1,
  title: "Capture bounded loopback browser evidence",
  handler: { id: "browser.capture", version: 1 },
  effect: "read",
  retry: { maxAttempts: 1 },
  access: {
    runPurposes: ["manual", "evaluation"],
    evaluationModes: ["real_provider"],
    requiresTrustedContext: true,
  },
  profile: { requirement: "forbidden" },
  inputSources: [
    { inputId: "targetId", source: { kind: "workflow_input" } },
    { inputId: "captureVideo", source: { kind: "workflow_input" } },
  ],
  inputSchema: BROWSER_CAPTURE_REQUEST_V1_SCHEMA,
  outputSchema: {
    type: "object",
    properties: { browserEvidence: BROWSER_EVIDENCE_RECEIPT_V1_SCHEMA },
    required: ["browserEvidence"],
    additionalProperties: false,
  },
};
