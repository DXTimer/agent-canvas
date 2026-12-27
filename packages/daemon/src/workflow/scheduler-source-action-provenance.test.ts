import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  canonicalWorkflowJson,
  type WorkflowActionCapabilityDefinition,
  type WorkflowActionResult,
  type WorkflowExecutionRun,
  type WorkflowResolvedActionSnapshot,
} from "@agent-canvas/shared";
import { workflowCapabilityDigest } from "./execution-dependencies";
import { trustedSourceActionBindings } from "./scheduler";

function digest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

const browserEvidenceSchema = {
  type: "object",
  properties: {
    revisionId: { type: "string" },
    screenshotDigest: { type: "string" },
  },
  required: ["revisionId", "screenshotDigest"],
  additionalProperties: false,
} as const;

const SOURCE_CAPABILITY = {
  capabilityId: "browser.capture",
  version: 1,
  title: "Capture browser evidence",
  handler: { id: "browser.capture", version: 1 },
  effect: "read",
  retry: { maxAttempts: 1 },
  access: {
    runPurposes: ["evaluation"],
    evaluationModes: ["real_provider"],
    requiresTrustedContext: true,
  },
  profile: { requirement: "forbidden" },
  inputSources: [],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  outputSchema: {
    type: "object",
    properties: { browserEvidence: browserEvidenceSchema, diagnostic: { type: "string" } },
    required: ["browserEvidence", "diagnostic"],
    additionalProperties: false,
  },
} as const satisfies WorkflowActionCapabilityDefinition;

const TARGET_CAPABILITY = {
  capabilityId: "review_package.render",
  version: 2,
  title: "Render browser-aware review package",
  handler: { id: "review_package.render", version: 2 },
  effect: "read",
  retry: { maxAttempts: 1 },
  access: {
    runPurposes: ["evaluation"],
    evaluationModes: ["real_provider"],
    requiresTrustedContext: true,
  },
  profile: { requirement: "forbidden" },
  inputSources: [
    {
      inputId: "browserEvidence",
      source: { kind: "action", capabilityId: "browser.capture", version: 1 },
    },
  ],
  inputSchema: {
    type: "object",
    properties: { browserEvidence: browserEvidenceSchema },
    required: ["browserEvidence"],
    additionalProperties: false,
  },
  outputSchema: { type: "object", properties: {}, additionalProperties: false },
} as const satisfies WorkflowActionCapabilityDefinition;

const INSTALLED_CAPABILITIES = [SOURCE_CAPABILITY, TARGET_CAPABILITY] as const;

function resolvedAction(
  revisionId: string,
  options: { corruptCapability?: boolean } = {},
): WorkflowResolvedActionSnapshot {
  return {
    capability: {
      ...SOURCE_CAPABILITY,
      ...(options.corruptCapability ? { title: "Caller-substituted capability" } : {}),
      digest: workflowCapabilityDigest(SOURCE_CAPABILITY),
    },
    context: { hostId: "host-1", contextId: "context-1", contextRevisionId: revisionId },
    runPurpose: "evaluation",
    evaluationMode: "real_provider",
  };
}

function runFixture(
  options: {
    bindingOutputId?: "browserEvidence" | "diagnostic";
    corruptResultDigest?: boolean;
    corruptResolvedCapability?: boolean;
    corruptTargetInput?: boolean;
    invalidOutputs?: boolean;
  } = {},
): WorkflowExecutionRun {
  const browserEvidence = { revisionId: "head-a", screenshotDigest: digest("png") };
  const outputs = options.invalidOutputs
    ? { browserEvidence }
    : { browserEvidence, diagnostic: "unrelated diagnostic" };
  const result: WorkflowActionResult = {
    status: "succeeded",
    summary: "Captured browser evidence.",
    outputs,
    artifacts: [
      {
        kind: "screenshot",
        name: "secret artifact name",
        mediaType: "image/png",
        uri: "file:///private/secret/browser.png",
        content: "secret artifact content",
        digest: digest("bytes-that-do-not-match-content"),
      },
    ],
    evidence: [{ kind: "caller.kind", value: { secret: "unprojected receipt value" } }],
  };
  const sourceOutputId = options.bindingOutputId ?? "browserEvidence";
  const selectedOutput = outputs[sourceOutputId];
  return {
    id: "run-1",
    versionSnapshot: {
      executable: {
        steps: [
          {
            id: "browser",
            kind: "action",
            capability: { capabilityId: "browser.capture", version: 1 },
          },
          {
            id: "package",
            kind: "action",
            capability: { capabilityId: "review_package.render", version: 2 },
          },
          {
            id: "unbound-package",
            kind: "action",
            capability: { capabilityId: "review_package.render", version: 2 },
          },
          { id: "analysis", kind: "agent" },
        ],
        dataBindings: [
          {
            id: "browser-to-package",
            source: { kind: "step_output", stepId: "browser", outputId: sourceOutputId },
            target: { kind: "step_input", stepId: "package", inputId: "browserEvidence" },
          },
          {
            id: "analysis-to-package",
            source: { kind: "step_output", stepId: "analysis", outputId: "analysis" },
            target: { kind: "step_input", stepId: "package", inputId: "analysis" },
          },
        ],
      },
    },
    resolvedActions: {
      browser: resolvedAction("head-a", {
        corruptCapability: options.corruptResolvedCapability,
      }),
    },
    steps: [
      {
        runId: "run-1",
        stepId: "browser",
        kind: "action",
        status: "succeeded",
        attempt: 2,
        inputs: {},
        outputs,
        updatedAt: "2026-09-09T00:00:03.000Z",
        completedAt: "2026-09-09T00:00:03.000Z",
      },
      {
        runId: "run-1",
        stepId: "package",
        kind: "action",
        status: "running",
        attempt: 1,
        inputs: {
          browserEvidence: options.corruptTargetInput ? { forged: true } : selectedOutput,
        },
        outputs: {},
        updatedAt: "2026-09-09T00:00:03.000Z",
      },
      {
        runId: "run-1",
        stepId: "unbound-package",
        kind: "action",
        status: "pending",
        attempt: 0,
        inputs: {},
        outputs: {},
        updatedAt: "2026-09-09T00:00:03.000Z",
      },
    ],
    attempts: [
      {
        id: "attempt-old",
        runId: "run-1",
        stepId: "browser",
        attempt: 1,
        attemptFence: "old-secret-fence",
        effectId: "effect-old",
        status: "succeeded",
        resultDigest: digest(result),
        result,
        startedAt: "2026-09-09T00:00:00.000Z",
        updatedAt: "2026-09-09T00:00:01.000Z",
        completedAt: "2026-09-09T00:00:01.000Z",
      },
      {
        id: "attempt-current",
        runId: "run-1",
        stepId: "browser",
        attempt: 2,
        attemptFence: "current-secret-fence",
        effectId: "effect-current",
        status: "succeeded",
        resultDigest: options.corruptResultDigest ? digest("corrupt") : digest(result),
        result,
        startedAt: "2026-09-09T00:00:02.000Z",
        updatedAt: "2026-09-09T00:00:03.000Z",
        completedAt: "2026-09-09T00:00:03.000Z",
      },
    ],
    artifacts: [
      {
        id: "mutable-artifact-row",
        runId: "run-1",
        stepId: "browser",
        attempt: 2,
        kind: "screenshot",
        name: "different persisted metadata",
        mediaType: "text/html; caller=content",
        uri: "file:///private/secret/changed-after-outcome.png",
        content: "mutable artifact row content",
        digest: digest("forged-row-digest"),
        applicability: { kind: "run", caller: "extra" },
        createdAt: "2026-09-09T00:00:04.000Z",
      },
    ],
    evidence: [
      {
        id: "mutable-evidence-row",
        runId: "run-1",
        stepId: "browser",
        attempt: 2,
        kind: "caller.kind.changed",
        state: "valid",
        value: { secret: "mutable evidence row value" },
        applicability: { kind: "run", caller: "extra" },
        observedAt: "2026-09-09T00:00:04.000Z",
      },
    ],
  } as unknown as WorkflowExecutionRun;
}

describe("trusted source-action provenance", () => {
  test("projects the exact binding and selected value from the latest authenticated attempt", () => {
    const source = trustedSourceActionBindings(runFixture(), "package", INSTALLED_CAPABILITIES)[
      "browser-to-package"
    ];
    expect(source).toMatchObject({
      bindingId: "browser-to-package",
      sourceStepId: "browser",
      sourceOutputId: "browserEvidence",
      targetStepId: "package",
      targetInputId: "browserEvidence",
      attemptId: "attempt-current",
      attempt: 2,
    });
    expect(source?.selectedOutputDigest).toBe(
      digest({ revisionId: "head-a", screenshotDigest: digest("png") }),
    );
    expect(source?.outputDigest).toBe(
      digest({
        browserEvidence: { revisionId: "head-a", screenshotDigest: digest("png") },
        diagnostic: "unrelated diagnostic",
      }),
    );
    const serialized = canonicalWorkflowJson(source);
    expect(serialized).not.toContain("current-secret-fence");
    expect(serialized).not.toContain("file:///private/secret");
    expect(serialized).not.toContain("artifact");
    expect(serialized).not.toContain("caller.kind");
    expect(serialized).not.toContain("unprojected receipt value");
    expect(serialized).not.toContain("mutable evidence row value");
  });

  test("an unrelated bound output receives only its own selected-value digest", () => {
    const source = trustedSourceActionBindings(
      runFixture({ bindingOutputId: "diagnostic" }),
      "package",
      INSTALLED_CAPABILITIES,
    )["browser-to-package"];
    expect(source?.sourceOutputId).toBe("diagnostic");
    expect(source?.selectedOutputDigest).toBe(digest("unrelated diagnostic"));
    expect(canonicalWorkflowJson(source)).not.toContain(digest("png"));
  });

  test("fails closed on result, selected input, schema, and resolved capability drift", () => {
    for (const fixture of [
      runFixture({ corruptResultDigest: true }),
      runFixture({ corruptTargetInput: true }),
      runFixture({ invalidOutputs: true }),
    ]) {
      expect(() => trustedSourceActionBindings(fixture, "package", INSTALLED_CAPABILITIES)).toThrow(
        "inconsistent persisted provenance",
      );
    }
    expect(() =>
      trustedSourceActionBindings(
        runFixture({ corruptResolvedCapability: true }),
        "package",
        INSTALLED_CAPABILITIES,
      ),
    ).toThrow("does not match its pinned action capability");
  });

  test("does not project unbound source actions", () => {
    expect(
      trustedSourceActionBindings(runFixture(), "unbound-package", INSTALLED_CAPABILITIES),
    ).toEqual({});
  });
});
