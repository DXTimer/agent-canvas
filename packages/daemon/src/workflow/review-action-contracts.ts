export type PullRequestCheckV1 = {
  name: string;
  state: "pending" | "passed" | "failed" | "cancelled" | "unknown";
  required: boolean;
};

export type PullRequestFileV1 = {
  path: string;
  status: "added" | "modified" | "removed" | "renamed";
  previousPath?: string;
  additions: number;
  deletions: number;
};

export type PullRequestSnapshotV1 = {
  version: 1;
  integrationId: string;
  repositoryId: string;
  repositoryIdentity: string;
  pullRequestNumber: number;
  title: string;
  url: string;
  state: "open" | "closed";
  draft: boolean;
  baseSha: string;
  headSha: string;
  files: readonly PullRequestFileV1[];
  checks: readonly PullRequestCheckV1[];
  filesComplete: boolean;
  checksComplete: boolean;
  observedAt: string;
  provenance: {
    adapterId: string;
    adapterVersion: number;
    installationBindingId: string;
  };
};

export type RepositoryVerificationV1 = {
  version: 1;
  profile: { id: string; version: number; digest: string };
  repositoryIdentity: string;
  headSha: string;
  observedCommandVersion: string;
  argvDigest: string;
  sandbox:
    | {
        kind: "macos_sandbox_exec";
        digest: string;
        networkDenied: true;
        userFilesIsolated: true;
      }
    | {
        kind: "docker_container";
        digest: string;
        platform: "linux-arm64";
        imageDigest: string;
        engineClientVersion: string;
        engineServerVersion: string;
        sourceTreeSha: string;
        sourceArchiveSha256: string;
        lockfileSha256: string;
        manifestsSha256: string;
        dependencySnapshotSha256: string;
        dependencyPreparationNetwork: "registry_for_pinned_manifests_only";
        verificationOutboundNetworkDenied: true;
        privateLoopback: true;
        hostFilesystemIsolated: true;
        testSummary: { passed: number; failed: number; skipped: number };
      };
  startedAt: string;
  completedAt: string;
  exitCode?: number;
  signal?: string;
  timedOut: boolean;
  outputLimitExceeded: boolean;
  passed: boolean;
  complete: boolean;
  stdout: { bytes: number; digest: string; truncated: boolean; tail: string };
  stderr: { bytes: number; digest: string; truncated: boolean; tail: string };
};

export type ReviewFindingV1 = {
  id: string;
  severity: "critical" | "high" | "medium" | "low";
  title: string;
  body: string;
  path?: string;
  line?: number;
};

export type ReviewAnalysisV1 = {
  version: 1;
  repositoryIdentity: string;
  headSha: string;
  summary: string;
  browserEvidenceRequired: boolean;
  findings: readonly ReviewFindingV1[];
};

export type ReviewPackageV1 = {
  version: 1;
  repositoryIdentity: string;
  pullRequestNumber: number;
  headSha: string;
  readyForHumanDecision: boolean;
  blockers: readonly string[];
  checks: readonly PullRequestCheckV1[];
  verification: RepositoryVerificationV1;
  analysis: ReviewAnalysisV1;
  findings: readonly ReviewFindingV1[];
};

const stringSchema = { type: "string" } as const;
const digestSchema = { type: "string" } as const;
const checkSchema = {
  type: "object",
  properties: {
    name: stringSchema,
    state: { enum: ["pending", "passed", "failed", "cancelled", "unknown"] },
    required: { type: "boolean" },
  },
  required: ["name", "state", "required"],
  additionalProperties: false,
} as const;
const fileSchema = {
  type: "object",
  properties: {
    path: stringSchema,
    status: { enum: ["added", "modified", "removed", "renamed"] },
    previousPath: stringSchema,
    additions: { type: "integer" },
    deletions: { type: "integer" },
  },
  required: ["path", "status", "additions", "deletions"],
  additionalProperties: false,
} as const;

export const PULL_REQUEST_SNAPSHOT_V1_SCHEMA = {
  type: "object",
  properties: {
    version: { const: 1 },
    integrationId: stringSchema,
    repositoryId: stringSchema,
    repositoryIdentity: stringSchema,
    pullRequestNumber: { type: "integer" },
    title: stringSchema,
    url: stringSchema,
    state: { enum: ["open", "closed"] },
    draft: { type: "boolean" },
    baseSha: stringSchema,
    headSha: stringSchema,
    files: { type: "array", items: fileSchema },
    checks: { type: "array", items: checkSchema },
    filesComplete: { type: "boolean" },
    checksComplete: { type: "boolean" },
    observedAt: stringSchema,
    provenance: {
      type: "object",
      properties: {
        adapterId: stringSchema,
        adapterVersion: { type: "integer" },
        installationBindingId: stringSchema,
      },
      required: ["adapterId", "adapterVersion", "installationBindingId"],
      additionalProperties: false,
    },
  },
  required: [
    "version",
    "integrationId",
    "repositoryId",
    "repositoryIdentity",
    "pullRequestNumber",
    "title",
    "url",
    "state",
    "draft",
    "baseSha",
    "headSha",
    "files",
    "checks",
    "filesComplete",
    "checksComplete",
    "observedAt",
    "provenance",
  ],
  additionalProperties: false,
} as const;

const boundedOutputSchema = {
  type: "object",
  properties: {
    bytes: { type: "integer" },
    digest: digestSchema,
    truncated: { type: "boolean" },
    tail: stringSchema,
  },
  required: ["bytes", "digest", "truncated", "tail"],
  additionalProperties: false,
} as const;

export const REPOSITORY_VERIFICATION_V1_SCHEMA = {
  type: "object",
  properties: {
    version: { const: 1 },
    profile: {
      type: "object",
      properties: { id: stringSchema, version: { type: "integer" }, digest: digestSchema },
      required: ["id", "version", "digest"],
      additionalProperties: false,
    },
    repositoryIdentity: stringSchema,
    headSha: stringSchema,
    observedCommandVersion: stringSchema,
    argvDigest: digestSchema,
    sandbox: {
      type: "object",
      properties: {
        kind: { enum: ["macos_sandbox_exec", "docker_container"] },
        digest: digestSchema,
        networkDenied: { const: true },
        userFilesIsolated: { const: true },
        platform: { const: "linux-arm64" },
        imageDigest: digestSchema,
        engineClientVersion: stringSchema,
        engineServerVersion: stringSchema,
        sourceTreeSha: stringSchema,
        sourceArchiveSha256: digestSchema,
        lockfileSha256: digestSchema,
        manifestsSha256: digestSchema,
        dependencySnapshotSha256: digestSchema,
        dependencyPreparationNetwork: { const: "registry_for_pinned_manifests_only" },
        verificationOutboundNetworkDenied: { const: true },
        privateLoopback: { const: true },
        hostFilesystemIsolated: { const: true },
        testSummary: {
          type: "object",
          properties: {
            passed: { type: "integer" },
            failed: { type: "integer" },
            skipped: { type: "integer" },
          },
          required: ["passed", "failed", "skipped"],
          additionalProperties: false,
        },
      },
      required: ["kind", "digest"],
      additionalProperties: false,
    },
    startedAt: stringSchema,
    completedAt: stringSchema,
    exitCode: { type: "integer" },
    signal: stringSchema,
    timedOut: { type: "boolean" },
    outputLimitExceeded: { type: "boolean" },
    passed: { type: "boolean" },
    complete: { type: "boolean" },
    stdout: boundedOutputSchema,
    stderr: boundedOutputSchema,
  },
  required: [
    "version",
    "profile",
    "repositoryIdentity",
    "headSha",
    "observedCommandVersion",
    "argvDigest",
    "sandbox",
    "startedAt",
    "completedAt",
    "timedOut",
    "outputLimitExceeded",
    "passed",
    "complete",
    "stdout",
    "stderr",
  ],
  additionalProperties: false,
} as const;

const findingSchema = {
  type: "object",
  properties: {
    id: stringSchema,
    severity: { enum: ["critical", "high", "medium", "low"] },
    title: stringSchema,
    body: stringSchema,
    path: stringSchema,
    line: { type: "integer" },
  },
  required: ["id", "severity", "title", "body"],
  additionalProperties: false,
} as const;

export const REVIEW_ANALYSIS_V1_SCHEMA = {
  type: "object",
  properties: {
    version: { const: 1 },
    repositoryIdentity: stringSchema,
    headSha: stringSchema,
    summary: stringSchema,
    browserEvidenceRequired: { type: "boolean" },
    findings: { type: "array", items: findingSchema },
  },
  required: [
    "version",
    "repositoryIdentity",
    "headSha",
    "summary",
    "browserEvidenceRequired",
    "findings",
  ],
  additionalProperties: false,
} as const;

export const REVIEW_PACKAGE_V1_SCHEMA = {
  type: "object",
  properties: {
    version: { const: 1 },
    repositoryIdentity: stringSchema,
    pullRequestNumber: { type: "integer" },
    headSha: stringSchema,
    readyForHumanDecision: { type: "boolean" },
    blockers: { type: "array", items: stringSchema },
    checks: { type: "array", items: checkSchema },
    verification: REPOSITORY_VERIFICATION_V1_SCHEMA,
    analysis: REVIEW_ANALYSIS_V1_SCHEMA,
    findings: { type: "array", items: findingSchema },
  },
  required: [
    "version",
    "repositoryIdentity",
    "pullRequestNumber",
    "headSha",
    "readyForHumanDecision",
    "blockers",
    "checks",
    "verification",
    "analysis",
    "findings",
  ],
  additionalProperties: false,
} as const;

export const REVIEW_ACTION_INPUT_SCHEMAS = {
  pullRequestSnapshot: {
    type: "object",
    properties: {
      integrationId: stringSchema,
      repositoryId: stringSchema,
      pullRequestNumber: { type: "integer" },
      expectedHeadSha: stringSchema,
    },
    required: ["integrationId", "repositoryId", "pullRequestNumber"],
    additionalProperties: false,
  },
  repositoryVerification: {
    type: "object",
    properties: { snapshot: PULL_REQUEST_SNAPSHOT_V1_SCHEMA },
    required: ["snapshot"],
    additionalProperties: false,
  },
  reviewPackage: {
    type: "object",
    properties: {
      snapshot: PULL_REQUEST_SNAPSHOT_V1_SCHEMA,
      verification: REPOSITORY_VERIFICATION_V1_SCHEMA,
      analysis: REVIEW_ANALYSIS_V1_SCHEMA,
    },
    required: ["snapshot", "verification", "analysis"],
    additionalProperties: false,
  },
} as const;

export const REVIEW_ACTION_OUTPUT_SCHEMAS = {
  pullRequestSnapshot: {
    type: "object",
    properties: { snapshot: PULL_REQUEST_SNAPSHOT_V1_SCHEMA },
    required: ["snapshot"],
    additionalProperties: false,
  },
  repositoryVerification: {
    type: "object",
    properties: { verification: REPOSITORY_VERIFICATION_V1_SCHEMA },
    required: ["verification"],
    additionalProperties: false,
  },
  reviewPackage: {
    type: "object",
    properties: { reviewPackage: REVIEW_PACKAGE_V1_SCHEMA, markdown: stringSchema },
    required: ["reviewPackage", "markdown"],
    additionalProperties: false,
  },
} as const;
