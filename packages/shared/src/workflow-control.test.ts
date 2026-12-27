import { describe, expect, test } from "bun:test";
import { canonicalWorkflowJson } from "./workflow-domain";
import {
  WORKFLOW_CONTROL_DOCUMENT_SCHEMA_VERSION,
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  applyWorkflowDraftMutations,
  emptyWorkflowLayout,
  validateWorkflowDraft,
  workflowCanonicalDigest,
  workflowExecutableDigest,
  workflowMutationTouchesExecutable,
  type WorkflowExecutableDocument,
  type WorkflowVersion,
} from "./workflow-authoring";
import {
  DEFAULT_WORKFLOW_CONTROL_LIMITS,
  buildWorkflowControlClosureSnapshot,
  buildWorkflowExternalWaitCorrelation,
  validateWorkflowControlReferences,
  workflowExecutionRepeatProjectionIssue,
  workflowExternalWaitCorrelationMatches,
  workflowExternalWaitContextMatches,
  type WorkflowControlLimits,
  type WorkflowExecutionExternalWait,
  type WorkflowExecutionRecovery,
  type WorkflowExecutionRepeat,
  type WorkflowExternalEventIntegrationSnapshot,
} from "./workflow-control";
import {
  workflowExecutableDocumentSchema,
  workflowDraftMutationSchema,
} from "./schemas/workflow-authoring";
import type { WorkflowExternalEventContract } from "./workflow-triggers";

const stringSchema = { type: "string" };

test("retains typed wait correlation and closed controller recovery targets", () => {
  const correlation = buildWorkflowExternalWaitCorrelation("subject", { id: 7 });
  expect(workflowExternalWaitCorrelationMatches(correlation, { id: 7 })).toBe(true);
  expect(workflowExternalWaitCorrelationMatches(correlation, { id: "7" })).toBe(false);
  expect(workflowExternalWaitCorrelationMatches(correlation, "[object Object]")).toBe(false);
  expect(workflowExternalWaitCorrelationMatches(correlation, undefined)).toBe(false);
  expect(
    workflowExternalWaitCorrelationMatches(
      buildWorkflowExternalWaitCorrelation("subject", null),
      NaN,
    ),
  ).toBe(false);
  expect(() => buildWorkflowExternalWaitCorrelation("subject", undefined as never)).toThrow(
    /finite, acyclic JSON/u,
  );
  expect(() => buildWorkflowExternalWaitCorrelation("subject", Number.NaN)).toThrow(
    /finite, acyclic JSON/u,
  );
  expect(() => buildWorkflowExternalWaitCorrelation("subject", Number.POSITIVE_INFINITY)).toThrow(
    /finite, acyclic JSON/u,
  );
  expect(() => buildWorkflowExternalWaitCorrelation("subject", (() => {}) as never)).toThrow(
    /finite, acyclic JSON/u,
  );
  expect(() => buildWorkflowExternalWaitCorrelation("subject", Symbol("id") as never)).toThrow(
    /finite, acyclic JSON/u,
  );
  expect(() => buildWorkflowExternalWaitCorrelation("subject", Array(1) as never)).toThrow(
    /finite, acyclic JSON/u,
  );
  expect(() =>
    buildWorkflowExternalWaitCorrelation("subject", new Array(4_294_967_295) as never),
  ).toThrow(/finite, acyclic JSON/u);
  expect(
    workflowExternalWaitCorrelationMatches(
      buildWorkflowExternalWaitCorrelation("subject", []),
      Array(1),
    ),
  ).toBe(false);
  const symbolOnly = { [Symbol("hidden")]: "value" };
  expect(() => buildWorkflowExternalWaitCorrelation("subject", symbolOnly as never)).toThrow(
    /finite, acyclic JSON/u,
  );
  expect(
    workflowExternalWaitCorrelationMatches(
      buildWorkflowExternalWaitCorrelation("subject", {}),
      symbolOnly,
    ),
  ).toBe(false);

  const failedRepeat = {
    runId: "run-1",
    stepId: "repeat-1",
    status: "failed",
    startedIterations: 1,
    completedIterations: 1,
    maxIterations: 3,
    iterations: [
      {
        iteration: 1,
        invocationId: "invocation-1",
        childRunId: "child-1",
        childResultDigest: "sha256:failed",
        stop: { kind: "not_evaluated", reason: "child_failed" },
        completedAt: "2026-09-09T00:01:00.000Z",
      },
    ],
    deadlineAt: "2026-09-09T01:00:00.000Z",
  } satisfies WorkflowExecutionRepeat;
  const recovery = {
    id: "recovery-1",
    rootRunId: "run-1",
    runId: "run-1",
    stepId: "repeat-1",
    target: { kind: "controller", controllerKind: "repeat", controllerId: "repeat-1" },
    kind: "child_unknown_completion",
    status: "open",
    allowedActions: ["cancel", "fail", "retry_after_reconciliation"],
    reason: "Child completion is unknown.",
    openedAt: "2026-09-09T00:00:00.000Z",
  } satisfies WorkflowExecutionRecovery;
  expect(failedRepeat.status).toBe("failed");
  expect(workflowExecutionRepeatProjectionIssue(failedRepeat)).toBeUndefined();
  expect(
    workflowExecutionRepeatProjectionIssue({ ...failedRepeat, completedIterations: 0 }),
  ).toMatch(/inconsistent/u);
  const nonMatchingReceipt = {
    iteration: 1,
    invocationId: "invocation-1",
    childRunId: "child-1",
    childResultDigest: "sha256:one",
    stop: {
      kind: "evaluated" as const,
      valueJson: '"again"',
      valueDigest: workflowCanonicalDigest("again"),
      matched: false,
    },
    completedAt: "2026-09-09T00:01:00.000Z",
  };
  const matchingReceipt = {
    ...nonMatchingReceipt,
    stop: {
      kind: "evaluated" as const,
      valueJson: '"done"',
      valueDigest: workflowCanonicalDigest("done"),
      matched: true,
    },
  };
  const laterReceipt = {
    ...nonMatchingReceipt,
    iteration: 2,
    invocationId: "invocation-2",
    childRunId: "child-2",
    completedAt: "2026-09-09T00:02:00.000Z",
  };
  expect(
    workflowExecutionRepeatProjectionIssue({
      ...failedRepeat,
      status: "running",
      startedIterations: 2,
      completedIterations: 2,
      iterations: [failedRepeat.iterations[0]!, laterReceipt],
    }),
  ).toMatch(/No repeat receipt may follow/u);
  expect(
    workflowExecutionRepeatProjectionIssue({
      ...failedRepeat,
      status: "running",
      startedIterations: 2,
      completedIterations: 2,
      iterations: [matchingReceipt, laterReceipt],
    }),
  ).toMatch(/No repeat receipt may follow/u);
  expect(
    workflowExecutionRepeatProjectionIssue({
      ...failedRepeat,
      status: "running",
      iterations: [matchingReceipt],
    }),
  ).toMatch(/must terminalize/u);
  expect(
    workflowExecutionRepeatProjectionIssue({
      ...failedRepeat,
      status: "running",
      maxIterations: 1,
      iterations: [nonMatchingReceipt],
    }),
  ).toMatch(/iteration limit/u);
  expect(recovery.target).toEqual({
    kind: "controller",
    controllerKind: "repeat",
    controllerId: "repeat-1",
  });

  const matchedWait = {
    id: "wait-1",
    runId: "run-1",
    stepId: "wait-1",
    status: "matched",
    eventContract: { capabilityId: "event", version: 1 },
    integrationId: "integration-1",
    ingressAuthority: {
      definitionId: "github",
      definitionVersion: 1,
      bindingDigest: "sha256:binding",
    },
    correlation: buildWorkflowExternalWaitCorrelation("fact", "fact-1"),
    applicability: { kind: "run" },
    notBeforeAt: "2026-09-09T00:00:00.000Z",
    deadlineAt: "2026-09-09T01:00:00.000Z",
    openedAt: "2026-09-09T00:00:01.000Z",
    matchedReceiptId: "receipt-1",
    matchedFactId: "fact-1",
    matchedFactDigest: "sha256:fact",
    matchedObservedAt: "2026-09-09T00:00:02.000Z",
    matchedAcceptedAt: "2026-09-09T00:00:03.000Z",
    resolvedAt: "2026-09-09T00:00:03.000Z",
  } satisfies WorkflowExecutionExternalWait;
  expect(matchedWait.matchedReceiptId).toBe("receipt-1");

  const inertLegacyRecovery = {
    id: "legacy-recovery",
    rootRunId: "run-1",
    runId: "run-1",
    stepId: "legacy-step",
    kind: "legacy_inert",
    target: {
      kind: "legacy_attempt",
      attemptId: "attempt-legacy",
      effectId: "effect-legacy",
      resumeState: "inert",
    },
    status: "resolved",
    resolvedAt: "2026-09-09T00:00:00.000Z",
    allowedActions: [],
    reason: "Imported legacy recovery is inert.",
    openedAt: "2026-09-09T00:00:00.000Z",
  } satisfies WorkflowExecutionRecovery;
  expect(inertLegacyRecovery.allowedActions).toEqual([]);
});

function childExecutable(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 2,
    title: "One child iteration",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "draft", schema: stringSchema, required: true }],
    outputs: [
      { id: "status", schema: stringSchema, required: true },
      { id: "nextDraft", schema: stringSchema, required: true },
    ],
    steps: [
      {
        id: "work",
        kind: "agent",
        title: "Work",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [{ id: "draft", schema: stringSchema, required: true }],
        outputPorts: [
          { id: "status", schema: stringSchema, required: true },
          { id: "nextDraft", schema: stringSchema, required: true },
        ],
        objective: "Produce the next result.",
        execution: {
          profileId: "default",
          context: { kind: "run_default" },
          capabilityReferences: [],
          skillReferences: [],
          mcpReferences: [],
          authority: { mode: "read_only" },
          limits: {},
          resultContract: { acceptance: "accept_valid_report" },
        },
      },
    ],
    dataBindings: [
      {
        id: "draft-in",
        source: { kind: "workflow_input", inputId: "draft" },
        target: { kind: "step_input", stepId: "work", inputId: "draft" },
      },
      {
        id: "status-out",
        source: { kind: "step_output", stepId: "work", outputId: "status" },
        target: { kind: "workflow_output", outputId: "status" },
      },
      {
        id: "draft-out",
        source: { kind: "step_output", stepId: "work", outputId: "nextDraft" },
        target: { kind: "workflow_output", outputId: "nextDraft" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function version(
  workflowId: string,
  executable: WorkflowExecutableDocument,
  number = 1,
): WorkflowVersion {
  return {
    workflowId,
    version: number,
    digest: workflowExecutableDigest(executable),
    sourceDraftRevision: 1,
    executable,
    executableSnapshot: canonicalWorkflowJson(executable),
    activatedBy: { kind: "human", id: "owner" },
    activatedAt: "2026-09-09T00:00:00.000Z",
  };
}

const pullRequestEvent: WorkflowExternalEventContract = {
  capabilityId: "pull_request_merged",
  version: 1,
  subjectKeyField: "pullRequestId",
  repositorySubject: { repositoryIdField: "repositoryId" },
  fields: [
    { id: "pullRequestId", schema: stringSchema },
    { id: "repositoryId", schema: stringSchema },
    { id: "headSha", schema: stringSchema },
    { id: "action", schema: { type: "string", enum: ["merged"] } },
  ],
};

const githubIntegration: WorkflowExternalEventIntegrationSnapshot = {
  integrationId: "github-main",
  definitionId: "github",
  definitionVersion: 1,
  bindingDigest: "sha256:github-main-repo-123-context-local",
  eventContracts: [{ capabilityId: "pull_request_merged", version: 1 }],
  contextBindings: [
    {
      eventContract: { capabilityId: "pull_request_merged", version: 1 },
      eventContextFieldId: "repositoryId",
      eventRevisionFieldId: "headSha",
      eventContextId: "repo-123",
      localContextId: "context-local",
      revisionNamespace: "git_commit_sha",
    },
  ],
};

function rootExecutable(child: WorkflowVersion): WorkflowExecutableDocument {
  const target = {
    workflowId: child.workflowId,
    version: child.version,
    digest: child.digest,
  };
  return {
    documentSchemaVersion: 3,
    title: "Composed workflow",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [
      { id: "draft", schema: stringSchema, required: true },
      { id: "pullRequestId", schema: stringSchema, required: true },
      { id: "repositoryId", schema: stringSchema, required: true },
      { id: "contextId", schema: stringSchema, required: true },
      { id: "headSha", schema: stringSchema, required: true },
    ],
    outputs: [{ id: "mergedHead", schema: stringSchema, required: true }],
    steps: [
      {
        id: "invoke",
        kind: "invoke",
        title: "Invoke once",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [{ id: "draft", schema: stringSchema, required: true }],
        outputPorts: [{ id: "status", schema: stringSchema, required: true }],
        target,
        execution: { kind: "inherit_root" },
        inputBindings: [{ stepInputId: "draft", workflowInputId: "draft" }],
        outputBindings: [{ workflowOutputId: "status", stepOutputId: "status" }],
      },
      {
        id: "repeat",
        kind: "repeat",
        title: "Repeat explicitly",
        dependsOn: ["invoke"],
        dependencyJoin: "all",
        inputPorts: [{ id: "draft", schema: stringSchema, required: true }],
        outputPorts: [{ id: "status", schema: stringSchema, required: true }],
        target,
        execution: { kind: "inherit_root" },
        inputBindings: [
          {
            workflowInputId: "draft",
            initial: { kind: "step_input", inputId: "draft" },
            subsequent: { kind: "previous_child_output", outputId: "nextDraft" },
          },
        ],
        outputBindings: [{ workflowOutputId: "status", stepOutputId: "status" }],
        until: { kind: "child_output_equals", outputId: "status", value: "done" },
        maxIterations: 2,
        timeoutMs: 60_000,
        onExhausted: "needs_attention",
        onTimeout: "fail",
      },
      {
        id: "wait",
        kind: "external_wait",
        title: "Wait for merge",
        dependsOn: ["repeat"],
        dependencyJoin: "all",
        inputPorts: [
          { id: "pullRequestId", schema: stringSchema, required: true },
          { id: "repositoryId", schema: stringSchema, required: true },
          { id: "contextId", schema: stringSchema, required: true },
          { id: "headSha", schema: stringSchema, required: true },
        ],
        outputPorts: [{ id: "headSha", schema: stringSchema, required: true }],
        eventContract: { capabilityId: pullRequestEvent.capabilityId, version: 1 },
        integrationId: "github-main",
        predicates: [{ fieldId: "action", operator: "equals", value: "merged" }],
        correlation: { kind: "subject", subjectInputId: "pullRequestId" },
        causality: { kind: "dependency_completed", stepId: "repeat" },
        applicability: {
          kind: "context_revision",
          contextIdInputId: "contextId",
          eventContextInputId: "repositoryId",
          eventContextFieldId: "repositoryId",
          expectedRevisionInputId: "headSha",
          eventRevisionFieldId: "headSha",
          revisionNamespace: "git_commit_sha",
        },
        outputBindings: [{ fieldId: "headSha", stepOutputId: "headSha" }],
        timeoutMs: 3_600_000,
        onTimeout: "needs_attention",
      },
    ],
    dataBindings: [
      {
        id: "invoke-draft",
        source: { kind: "workflow_input", inputId: "draft" },
        target: { kind: "step_input", stepId: "invoke", inputId: "draft" },
      },
      {
        id: "repeat-draft",
        source: { kind: "workflow_input", inputId: "draft" },
        target: { kind: "step_input", stepId: "repeat", inputId: "draft" },
      },
      ...["pullRequestId", "repositoryId", "contextId", "headSha"].map((inputId) => ({
        id: `wait-${inputId}`,
        source: { kind: "workflow_input" as const, inputId },
        target: { kind: "step_input" as const, stepId: "wait", inputId },
      })),
      {
        id: "merged-head",
        source: { kind: "step_output", stepId: "wait", outputId: "headSha" },
        target: { kind: "workflow_output", outputId: "mergedHead" },
      },
    ],
    policies: { failureMode: "fail_fast", maxRunDurationMs: 7_200_000 },
  };
}

function singleInvokeExecutable(child: WorkflowVersion): WorkflowExecutableDocument {
  const source = rootExecutable(child);
  const invoke = source.steps[0]!;
  return {
    ...source,
    title: `Invoke ${child.workflowId}`,
    inputs: [{ id: "draft", schema: stringSchema, required: true }],
    outputs: [{ id: "status", schema: stringSchema, required: true }],
    steps: [invoke],
    dataBindings: [
      {
        id: "invoke-draft",
        source: { kind: "workflow_input", inputId: "draft" },
        target: { kind: "step_input", stepId: "invoke", inputId: "draft" },
      },
      {
        id: "invoke-status",
        source: { kind: "step_output", stepId: "invoke", outputId: "status" },
        target: { kind: "workflow_output", outputId: "status" },
      },
    ],
  };
}

describe("workflow control contracts", () => {
  test("requires an explicit audited schema-v3 upgrade before adding control nodes", () => {
    const child = version("child", childExecutable());
    const controlStep = rootExecutable(child).steps[0]!;
    const v2 = childExecutable();

    expect(() =>
      applyWorkflowDraftMutations({ executable: v2, layout: emptyWorkflowLayout() }, [
        { type: "add_step", step: controlStep },
      ]),
    ).toThrow("explicit schema-v3 upgrade");

    const upgraded = applyWorkflowDraftMutations(
      { executable: v2, layout: emptyWorkflowLayout() },
      [
        { type: "upgrade_document_schema", targetVersion: 3 },
        { type: "add_step", step: controlStep },
      ],
    );
    expect(v2.documentSchemaVersion).toBe(2);
    expect(upgraded.executable.documentSchemaVersion).toBe(3);
    expect(upgraded.executable.steps.at(-1)?.kind).toBe("invoke");
    expect(
      workflowMutationTouchesExecutable({ type: "upgrade_document_schema", targetVersion: 3 }),
    ).toBe(true);
    expect(
      workflowDraftMutationSchema.safeParse({ type: "add_step", step: controlStep }).success,
    ).toBe(true);
    expect(
      workflowDraftMutationSchema.safeParse({ type: "upgrade_document_schema", targetVersion: 2 })
        .success,
    ).toBe(false);
    expect(() =>
      applyWorkflowDraftMutations(upgraded, [
        { type: "upgrade_document_schema", targetVersion: 3 },
      ]),
    ).toThrow("cannot upgrade");

    const v1 = { ...childExecutable(), documentSchemaVersion: 1 as const };
    const upgradedV1 = applyWorkflowDraftMutations(
      { executable: v1, layout: emptyWorkflowLayout() },
      [{ type: "upgrade_document_schema", targetVersion: 3 }],
    );
    expect(v1.documentSchemaVersion).toBe(1);
    expect(upgradedV1.executable.documentSchemaVersion).toBe(3);
  });

  test("preserves v1/v2 parsing while admitting closed v3 control shapes only", () => {
    const child = version("child", childExecutable());
    const v3 = rootExecutable(child);
    const v2WithControl = { ...structuredClone(v3), documentSchemaVersion: 2 };
    const unknown = structuredClone(v3) as unknown as { steps: Array<Record<string, unknown>> };
    unknown.steps[0]!.providerPayload = { unsafe: true };
    const revisionOnly = structuredClone(v3) as unknown as {
      steps: Array<{ kind: string; applicability?: Record<string, unknown> }>;
    };
    const revisionOnlyWait = revisionOnly.steps.find((step) => step.kind === "external_wait");
    if (!revisionOnlyWait?.applicability) throw new Error("fixture");
    delete revisionOnlyWait.applicability.eventContextInputId;
    delete revisionOnlyWait.applicability.eventContextFieldId;
    delete revisionOnlyWait.applicability.revisionNamespace;

    expect(workflowExecutableDocumentSchema.safeParse(childExecutable()).success).toBe(true);
    expect(workflowExecutableDocumentSchema.safeParse(v3).success).toBe(true);
    expect(workflowExecutableDocumentSchema.safeParse(v2WithControl).success).toBe(false);
    expect(workflowExecutableDocumentSchema.safeParse(unknown).success).toBe(false);
    expect(workflowExecutableDocumentSchema.safeParse(revisionOnly).success).toBe(false);
    expect(validateWorkflowDraft({ executable: v3, layout: emptyWorkflowLayout() })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "workflow_control_runtime_unsupported" }),
      ]),
    );
    expect(
      validateWorkflowDraft(
        { executable: v3, layout: emptyWorkflowLayout() },
        { controlRuntimeSupported: true },
      ),
    ).toEqual([]);
  });

  test("keeps canonical v1/v2 bytes and digest identities unchanged", () => {
    expect(WORKFLOW_DOCUMENT_SCHEMA_VERSION).toBe(2);
    expect(WORKFLOW_CONTROL_DOCUMENT_SCHEMA_VERSION).toBe(3);
    const base = {
      title: "compat",
      triggers: [{ id: "manual", kind: "manual" as const }],
      inputs: [],
      outputs: [],
      steps: [],
      dataBindings: [],
      policies: { failureMode: "fail_fast" as const },
    };
    const v1: WorkflowExecutableDocument = { ...base, documentSchemaVersion: 1 };
    const v2: WorkflowExecutableDocument = { ...base, documentSchemaVersion: 2 };

    expect(canonicalWorkflowJson(workflowExecutableDocumentSchema.parse(v1))).toBe(
      canonicalWorkflowJson(v1),
    );
    expect(canonicalWorkflowJson(workflowExecutableDocumentSchema.parse(v2))).toBe(
      canonicalWorkflowJson(v2),
    );
    expect(workflowExecutableDigest(v1)).toBe("fnv1a64:add31f71d54b19d0");
    expect(workflowExecutableDigest(v2)).toBe("fnv1a64:5469c59f52fd63e5");
  });

  test("validates exact mappings and snapshots the transitive closure at root admission", () => {
    const child = version("child", childExecutable());
    const root = version("root", rootExecutable(child));
    const integrationWithRuntimeSecret = {
      ...githubIntegration,
      accessToken: "must-not-enter-the-closure",
      eventContracts: githubIntegration.eventContracts.map((reference) => ({
        ...reference,
        accessToken: "must-not-enter-a-nested-contract-reference",
      })),
      contextBindings: githubIntegration.contextBindings.map((binding) => ({
        ...binding,
        eventContract: {
          ...binding.eventContract,
          accessToken: "must-not-enter-a-nested-binding-reference",
        },
      })),
    };
    const catalog = {
      versions: [child],
      eventContracts: [pullRequestEvent],
      integrations: [integrationWithRuntimeSecret],
    };

    expect(
      validateWorkflowControlReferences({
        workflowId: root.workflowId,
        executable: root.executable,
        catalog,
      }),
    ).toEqual([]);
    const first = buildWorkflowControlClosureSnapshot({ root, catalog });
    const second = buildWorkflowControlClosureSnapshot({ root, catalog });
    expect(first.issues).toEqual([]);
    expect(first.snapshot).toMatchObject({
      root: { workflowId: "root", version: 1, digest: root.digest },
      versions: [{ reference: { workflowId: "child", version: 1, digest: child.digest } }],
      eventContracts: [{ capabilityId: "pull_request_merged", version: 1 }],
      integrations: [
        {
          integrationId: "github-main",
          definitionId: "github",
          definitionVersion: 1,
        },
      ],
      limits: DEFAULT_WORKFLOW_CONTROL_LIMITS,
    });
    expect(first.snapshot?.digest).toBe(second.snapshot?.digest);
    expect(first.snapshot?.integrations[0]).toEqual(githubIntegration);
    expect("accessToken" in (first.snapshot?.integrations[0] ?? {})).toBe(false);
    expect(JSON.stringify(first.snapshot?.integrations)).not.toContain("accessToken");

    const wrongDigest = structuredClone(root.executable);
    const wrongInvoke = wrongDigest.steps[0];
    if (wrongInvoke?.kind !== "invoke") throw new Error("fixture");
    wrongInvoke.target.digest = "fnv1a64:0000000000000000";
    expect(
      validateWorkflowControlReferences({
        workflowId: root.workflowId,
        executable: wrongDigest,
        catalog,
      }),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "workflow_version_unresolved" })]),
    );
  });

  test("requires a trusted provider context identity contract and exact field mapping", () => {
    const child = version("child", childExecutable());
    const root = rootExecutable(child);
    const withoutRepositorySubject = { ...pullRequestEvent, repositorySubject: undefined };

    expect(
      validateWorkflowControlReferences({
        workflowId: "root",
        executable: root,
        catalog: {
          versions: [child],
          eventContracts: [withoutRepositorySubject],
          integrations: [githubIntegration],
        },
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "wait_event_context_contract_invalid" }),
      ]),
    );

    const mismatched = structuredClone(root);
    const wait = mismatched.steps[2];
    if (wait?.kind !== "external_wait" || wait.applicability.kind !== "context_revision") {
      throw new Error("fixture");
    }
    wait.applicability.eventContextFieldId = "pullRequestId";
    expect(
      validateWorkflowControlReferences({
        workflowId: "root",
        executable: mismatched,
        catalog: {
          versions: [child],
          eventContracts: [pullRequestEvent],
          integrations: [githubIntegration],
        },
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "wait_event_context_contract_invalid" }),
        expect.objectContaining({ code: "wait_context_binding_unresolved" }),
      ]),
    );

    const aliased = structuredClone(root);
    const aliasedWait = aliased.steps[2];
    if (
      aliasedWait?.kind !== "external_wait" ||
      aliasedWait.applicability.kind !== "context_revision"
    ) {
      throw new Error("fixture");
    }
    aliasedWait.applicability.eventContextInputId = "contextId";
    expect(
      validateWorkflowControlReferences({
        workflowId: "root",
        executable: aliased,
        catalog: {
          versions: [child],
          eventContracts: [pullRequestEvent],
          integrations: [githubIntegration],
        },
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "wait_context_identity_inputs_aliased" }),
      ]),
    );
  });

  test("rejects unresolved integrations and integrations not authorized for the event contract", () => {
    const child = version("child", childExecutable());
    const unresolved = rootExecutable(child);
    const unresolvedWait = unresolved.steps[2];
    if (unresolvedWait?.kind !== "external_wait") throw new Error("fixture");
    unresolvedWait.integrationId = "arbitrary-user-value";
    expect(
      validateWorkflowControlReferences({
        workflowId: "root",
        executable: unresolved,
        catalog: {
          versions: [child],
          eventContracts: [pullRequestEvent],
          integrations: [githubIntegration],
        },
      }),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "wait_integration_unresolved" })]),
    );

    const unauthorizedIntegration = {
      ...githubIntegration,
      eventContracts: [],
      contextBindings: [],
    };
    expect(
      validateWorkflowControlReferences({
        workflowId: "root",
        executable: rootExecutable(child),
        catalog: {
          versions: [child],
          eventContracts: [pullRequestEvent],
          integrations: [unauthorizedIntegration],
        },
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "wait_integration_contract_unauthorized" }),
        expect.objectContaining({ code: "wait_context_binding_unresolved" }),
      ]),
    );
  });

  test("matches mutable waits only for exact provider/local context and revision namespace", () => {
    const child = version("child", childExecutable());
    const root = rootExecutable(child);
    const wait = root.steps[2];
    if (wait?.kind !== "external_wait") throw new Error("fixture");
    const match = (overrides?: {
      stepInputs?: Record<string, unknown>;
      eventFields?: Record<string, unknown>;
      integration?: WorkflowExternalEventIntegrationSnapshot;
    }) =>
      workflowExternalWaitContextMatches({
        step: wait,
        stepInputs: {
          contextId: "context-local",
          repositoryId: "repo-123",
          headSha: "sha-abc",
          ...overrides?.stepInputs,
        },
        eventFields: {
          repositoryId: "repo-123",
          headSha: "sha-abc",
          ...overrides?.eventFields,
        },
        integration: overrides?.integration ?? githubIntegration,
      });

    expect(match()).toBe(true);
    expect(match({ stepInputs: { contextId: "different-local-context" } })).toBe(false);
    expect(match({ eventFields: { repositoryId: "different-provider-repository" } })).toBe(false);

    const wrongRevisionField = structuredClone(wait);
    if (wrongRevisionField.applicability.kind !== "context_revision") throw new Error("fixture");
    wrongRevisionField.applicability.expectedRevisionInputId = "pullRequestId";
    wrongRevisionField.applicability.eventRevisionFieldId = "pullRequestId";
    expect(
      workflowExternalWaitContextMatches({
        step: wrongRevisionField,
        stepInputs: {
          contextId: "context-local",
          repositoryId: "repo-123",
          pullRequestId: "pr-42",
        },
        eventFields: { repositoryId: "repo-123", pullRequestId: "pr-42" },
        integration: githubIntegration,
      }),
    ).toBe(false);
    expect(
      match({
        integration: {
          ...githubIntegration,
          contextBindings: githubIntegration.contextBindings.map((binding) => ({
            ...binding,
            revisionNamespace: "provider_change_number",
          })),
        },
      }),
    ).toBe(false);
  });

  test("binds a revision namespace to the exact authenticated revision field", () => {
    const child = version("child", childExecutable());
    const root = rootExecutable(child);
    const wait = root.steps[2];
    if (wait?.kind !== "external_wait" || wait.applicability.kind !== "context_revision") {
      throw new Error("fixture");
    }
    wait.applicability.expectedRevisionInputId = "pullRequestId";
    wait.applicability.eventRevisionFieldId = "pullRequestId";

    expect(
      validateWorkflowControlReferences({
        workflowId: "root",
        executable: root,
        catalog: {
          versions: [child],
          eventContracts: [pullRequestEvent],
          integrations: [githubIntegration],
        },
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "wait_context_binding_unresolved" }),
      ]),
    );
  });

  test("rejects incompatible mappings, non-scalar repetition, and stale wait applicability", () => {
    const childDocument = childExecutable();
    childDocument.outputs = childDocument.outputs.map((output) =>
      output.id === "status" ? { ...output, schema: { type: "object" } } : output,
    );
    const child = version("child", childDocument);
    const root = rootExecutable(child);
    const invoke = root.steps[0];
    const wait = root.steps[2];
    if (invoke?.kind !== "invoke" || wait?.kind !== "external_wait") throw new Error("fixture");
    invoke.inputPorts = [{ id: "draft", schema: { type: "number" }, required: true }];
    wait.applicability = {
      kind: "context_revision",
      contextIdInputId: "contextId",
      eventContextInputId: "repositoryId",
      eventContextFieldId: "repositoryId",
      expectedRevisionInputId: "missingRevision",
      eventRevisionFieldId: "headSha",
      revisionNamespace: "git_commit_sha",
    };
    wait.causality = { kind: "dependency_completed", stepId: "not-an-ancestor" };

    const issues = validateWorkflowControlReferences({
      workflowId: "root",
      executable: root,
      catalog: {
        versions: [child],
        eventContracts: [pullRequestEvent],
        integrations: [githubIntegration],
      },
    });
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "incompatible_child_input_schema" }),
        expect.objectContaining({ code: "repeat_predicate_not_scalar" }),
        expect.objectContaining({ code: "wait_revision_schema_invalid" }),
        expect.objectContaining({ code: "wait_anchor_not_ancestor" }),
      ]),
    );
  });

  test("enforces configurable depth, iteration, timeout, and expanded child-run ceilings", () => {
    const child = version("child", childExecutable());
    const root = rootExecutable(child);
    const repeat = root.steps[1];
    if (repeat?.kind !== "repeat") throw new Error("fixture");
    repeat.maxIterations = 30;
    repeat.timeoutMs = DEFAULT_WORKFLOW_CONTROL_LIMITS.maxControlTimeoutMs + 1;

    const defaultIssues = validateWorkflowControlReferences({
      workflowId: "root",
      executable: root,
      catalog: {
        versions: [child],
        eventContracts: [pullRequestEvent],
        integrations: [githubIntegration],
      },
    });
    expect(defaultIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "repeat_bound_invalid" }),
        expect.objectContaining({ code: "control_timeout_invalid" }),
      ]),
    );

    const limits: WorkflowControlLimits = {
      maxInvocationDepth: 8,
      maxTotalChildRuns: 20,
      maxRepeatIterations: 40,
      maxControlTimeoutMs: DEFAULT_WORKFLOW_CONTROL_LIMITS.maxControlTimeoutMs + 1,
    };
    const configuredIssues = validateWorkflowControlReferences({
      workflowId: "root",
      executable: root,
      catalog: {
        versions: [child],
        eventContracts: [pullRequestEvent],
        integrations: [githubIntegration],
      },
      limits,
    });
    expect(configuredIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "workflow_child_run_budget_exceeded" }),
      ]),
    );
    expect(configuredIssues.some((issue) => issue.code === "repeat_bound_invalid")).toBe(false);
    expect(configuredIssues.some((issue) => issue.code === "control_timeout_invalid")).toBe(false);
  });

  test("rejects recursive exact-version graphs even when imported snapshots are corrupt", () => {
    const aDocument = rootExecutable(version("leaf", childExecutable()));
    const bDocument = rootExecutable(version("leaf", childExecutable()));
    const aInvoke = aDocument.steps[0];
    const bInvoke = bDocument.steps[0];
    if (aInvoke?.kind !== "invoke" || bInvoke?.kind !== "invoke") throw new Error("fixture");
    aDocument.steps = [aInvoke];
    bDocument.steps = [bInvoke];
    aDocument.outputs = [];
    bDocument.outputs = [];
    aDocument.dataBindings = aDocument.dataBindings.filter(
      (binding) => binding.target.kind === "step_input" && binding.target.stepId === "invoke",
    );
    bDocument.dataBindings = structuredClone(aDocument.dataBindings);
    aInvoke.target = { workflowId: "b", version: 1, digest: "b-digest" };
    bInvoke.target = { workflowId: "a", version: 1, digest: "a-digest" };
    const a = { ...version("a", aDocument), digest: "a-digest" };
    const b = { ...version("b", bDocument), digest: "b-digest" };

    const issues = validateWorkflowControlReferences({
      workflowId: "root",
      executable: aDocument,
      catalog: { versions: [a, b], eventContracts: [], integrations: [] },
    });
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "workflow_invocation_cycle" }),
        expect.objectContaining({ code: "workflow_version_snapshot_invalid" }),
      ]),
    );
  });

  test("bounds exact acyclic invocation depth independently of recursion", () => {
    const leaf = version("leaf", childExecutable());
    const middle = version("middle", singleInvokeExecutable(leaf));
    const root = singleInvokeExecutable(middle);
    const catalog = { versions: [middle, leaf], eventContracts: [], integrations: [] };
    const shallowLimits = {
      ...DEFAULT_WORKFLOW_CONTROL_LIMITS,
      maxInvocationDepth: 1,
    };

    expect(
      validateWorkflowControlReferences({
        workflowId: "root",
        executable: root,
        catalog,
        limits: shallowLimits,
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "workflow_invocation_depth_exceeded" }),
      ]),
    );
    expect(
      validateWorkflowControlReferences({
        workflowId: "root",
        executable: root,
        catalog,
        limits: { ...shallowLimits, maxInvocationDepth: 2 },
      }),
    ).toEqual([]);
  });
});
