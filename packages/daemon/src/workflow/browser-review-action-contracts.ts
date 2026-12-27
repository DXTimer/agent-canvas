import type { WorkflowActionCapabilityDefinition } from "@agent-canvas/shared";
import {
  PULL_REQUEST_SNAPSHOT_V1_SCHEMA,
  REPOSITORY_VERIFICATION_V1_SCHEMA,
  REVIEW_ANALYSIS_V1_SCHEMA,
  REVIEW_PACKAGE_V1_SCHEMA,
  type ReviewPackageV1,
} from "./review-action-contracts";
import { BROWSER_EVIDENCE_RECEIPT_V1_SCHEMA } from "./browser-action-contracts";
import type { BrowserArtifactVerificationReceipt } from "./browser-artifact-writer";

export type CertifiedBrowserArtifactV1 = Pick<
  BrowserArtifactVerificationReceipt,
  "artifactId" | "kind" | "mediaType" | "digest" | "uriDigest" | "verifiedAt"
> & {
  name: string;
  bytes: number;
};

export type BrowserEvidenceCertificationV1 = {
  version: 1;
  receiptDigest: string;
  source: {
    runId: string;
    bindingId: string;
    stepId: string;
    attemptId: string;
    attempt: number;
    resultDigest: string;
    outputDigest: string;
    selectedOutputDigest: string;
    completedAt: string;
  };
  implementation: {
    digest: string;
    adapterId: string;
    adapterVersion: number;
    libraryVersion: string;
    packageDigest: string;
    executionIsolation: "daemon_private_read_only_stage";
    engine: string;
    browserVersion: string;
    executableDigest: string;
    runtimeDigest: string;
  };
  target: {
    bindingId: string;
    targetDigest: string;
    sourceDigest: string;
  };
  applicability: {
    kind: "context_revision";
    contextId: string;
    revisionId: string;
  };
  timing: {
    startedAt: string;
    capturedAt: string;
    completedAt: string;
    durationMs: number;
  };
  screenshot: CertifiedBrowserArtifactV1 & { kind: "screenshot"; mediaType: "image/png" };
  video?: CertifiedBrowserArtifactV1 & { kind: "video"; mediaType: "video/mp4" };
};

export type BrowserReviewPackageV2 = Omit<ReviewPackageV1, "version"> & {
  version: 2;
  browserEvidence: BrowserEvidenceCertificationV1;
};

const stringSchema = { type: "string" } as const;
const digestSchema = stringSchema;
const sourceSchema = {
  type: "object",
  properties: {
    runId: stringSchema,
    bindingId: stringSchema,
    stepId: stringSchema,
    attemptId: stringSchema,
    attempt: { type: "integer" },
    resultDigest: digestSchema,
    outputDigest: digestSchema,
    selectedOutputDigest: digestSchema,
    completedAt: stringSchema,
  },
  required: [
    "runId",
    "bindingId",
    "stepId",
    "attemptId",
    "attempt",
    "resultDigest",
    "outputDigest",
    "selectedOutputDigest",
    "completedAt",
  ],
  additionalProperties: false,
} as const;

const certifiedArtifactSchema = {
  type: "object",
  properties: {
    artifactId: stringSchema,
    kind: { enum: ["screenshot", "video"] },
    name: stringSchema,
    mediaType: { enum: ["image/png", "video/mp4"] },
    bytes: { type: "integer" },
    digest: digestSchema,
    uriDigest: digestSchema,
    verifiedAt: stringSchema,
  },
  required: [
    "artifactId",
    "kind",
    "name",
    "mediaType",
    "bytes",
    "digest",
    "uriDigest",
    "verifiedAt",
  ],
  additionalProperties: false,
} as const;

export const BROWSER_EVIDENCE_CERTIFICATION_V1_SCHEMA = {
  type: "object",
  properties: {
    version: { const: 1 },
    receiptDigest: digestSchema,
    source: sourceSchema,
    implementation: {
      type: "object",
      properties: {
        digest: digestSchema,
        adapterId: stringSchema,
        adapterVersion: { type: "integer" },
        libraryVersion: stringSchema,
        packageDigest: digestSchema,
        executionIsolation: { const: "daemon_private_read_only_stage" },
        engine: stringSchema,
        browserVersion: stringSchema,
        executableDigest: digestSchema,
        runtimeDigest: digestSchema,
      },
      required: [
        "digest",
        "adapterId",
        "adapterVersion",
        "libraryVersion",
        "packageDigest",
        "executionIsolation",
        "engine",
        "browserVersion",
        "executableDigest",
        "runtimeDigest",
      ],
      additionalProperties: false,
    },
    target: {
      type: "object",
      properties: {
        bindingId: stringSchema,
        targetDigest: digestSchema,
        sourceDigest: digestSchema,
      },
      required: ["bindingId", "targetDigest", "sourceDigest"],
      additionalProperties: false,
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
    screenshot: {
      ...certifiedArtifactSchema,
      properties: {
        ...certifiedArtifactSchema.properties,
        kind: { const: "screenshot" },
        mediaType: { const: "image/png" },
      },
    },
    video: {
      ...certifiedArtifactSchema,
      properties: {
        ...certifiedArtifactSchema.properties,
        kind: { const: "video" },
        mediaType: { const: "video/mp4" },
      },
    },
  },
  required: [
    "version",
    "receiptDigest",
    "source",
    "implementation",
    "target",
    "applicability",
    "timing",
    "screenshot",
  ],
  additionalProperties: false,
} as const;

export const BROWSER_REVIEW_PACKAGE_V2_SCHEMA = {
  ...REVIEW_PACKAGE_V1_SCHEMA,
  properties: {
    ...REVIEW_PACKAGE_V1_SCHEMA.properties,
    version: { const: 2 },
    browserEvidence: BROWSER_EVIDENCE_CERTIFICATION_V1_SCHEMA,
  },
  required: [...REVIEW_PACKAGE_V1_SCHEMA.required, "browserEvidence"],
} as const;

export const BROWSER_REVIEW_INPUT_V2_SCHEMA = {
  type: "object",
  properties: {
    snapshot: PULL_REQUEST_SNAPSHOT_V1_SCHEMA,
    verification: REPOSITORY_VERIFICATION_V1_SCHEMA,
    analysis: REVIEW_ANALYSIS_V1_SCHEMA,
    browserEvidence: BROWSER_EVIDENCE_RECEIPT_V1_SCHEMA,
  },
  required: ["snapshot", "verification", "analysis", "browserEvidence"],
  additionalProperties: false,
} as const;

export const BROWSER_REVIEW_OUTPUT_V2_SCHEMA = {
  type: "object",
  properties: {
    reviewPackage: BROWSER_REVIEW_PACKAGE_V2_SCHEMA,
    markdown: stringSchema,
  },
  required: ["reviewPackage", "markdown"],
  additionalProperties: false,
} as const;

export const BROWSER_REVIEW_PACKAGE_CAPABILITY: WorkflowActionCapabilityDefinition = {
  capabilityId: "review_package.render",
  version: 2,
  title: "Render a browser-evidence-aware review package",
  handler: { id: "review_package.render", version: 2 },
  effect: "read",
  retry: { maxAttempts: 1 },
  access: {
    runPurposes: ["manual", "external_event", "evaluation"],
    evaluationModes: ["real_provider"],
    requiresTrustedContext: true,
  },
  profile: { requirement: "forbidden" },
  inputSources: [
    {
      inputId: "snapshot",
      source: { kind: "action", capabilityId: "pull_request.snapshot", version: 1 },
    },
    {
      inputId: "verification",
      source: { kind: "action", capabilityId: "repository.verification", version: 1 },
    },
    { inputId: "analysis", source: { kind: "agent" } },
    {
      inputId: "browserEvidence",
      source: { kind: "action", capabilityId: "browser.capture", version: 1 },
    },
  ],
  inputSchema: BROWSER_REVIEW_INPUT_V2_SCHEMA,
  outputSchema: BROWSER_REVIEW_OUTPUT_V2_SCHEMA,
};
