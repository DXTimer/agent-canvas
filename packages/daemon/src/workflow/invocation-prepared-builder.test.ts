import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type StartWorkflowExecutionRequest,
  type WorkflowExecutableDocument,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowResolvedActionSnapshot,
  type WorkflowResolvedExecutionSnapshot,
} from "@agent-canvas/shared";
import {
  buildWorkflowInvocationPreparedSnapshot,
  workflowInvocationFrozenResolutionDigest,
  type WorkflowInvocationFrozenResolutionPack,
} from "./invocation-prepared-builder";

const STRING = { type: "string" };
const EMPTY_OBJECT_SCHEMA = {
  type: "object",
  properties: {},
  required: [],
  additionalProperties: false,
};

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function fixture() {
  const executable: WorkflowExecutableDocument = {
    documentSchemaVersion: 1,
    title: "Pinned child",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "message", schema: STRING, required: true }],
    outputs: [],
    steps: [
      {
        id: "agent",
        title: "Read context",
        kind: "agent",
        objective: "Read the retained context.",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        execution: {
          profileId: "default",
          context: { kind: "run_default" },
          capabilityReferences: [],
          skillReferences: [],
          mcpReferences: [],
          authority: { mode: "read_only" },
          limits: { timeoutMs: 60_000 },
          resultContract: { acceptance: "accept_valid_report" },
        },
      },
      {
        id: "action",
        title: "Read metadata",
        kind: "action",
        capability: { capabilityId: "metadata.read", version: 1 },
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
  const version: WorkflowExecutionVersionSnapshot & { executable: WorkflowExecutableDocument } = {
    workflowId: "child",
    version: 3,
    digest: workflowExecutableDigest(executable),
    sourceDraftRevision: 7,
    executableSnapshot: canonicalWorkflowJson(executable),
    executable,
  };
  const request: StartWorkflowExecutionRequest = {
    workflowId: "child",
    version: 3,
    inputs: { message: "first" },
    execution: {
      contextId: "context-1",
      contextRevisionId: "revision-1",
      providerInstanceId: "codex-app-server",
      runtimeMode: "approval-required",
      runtimeAdapter: "codex-cli",
    },
  };
  const resolvedAgent: WorkflowResolvedExecutionSnapshot = {
    hostId: "host-1",
    contextId: "context-1",
    contextRevisionId: "revision-1",
    runtimeAdapter: "codex-cli",
    providerInstanceId: "codex-app-server",
    providerTransport: "codex-app-server",
    providerConfigDigest: "sha256:provider-config",
    runtimeMode: "approval-required",
    profileId: "default",
    capabilityReferences: [],
    skillReferences: [],
    mcpReferences: [],
    authority: { mode: "read_only" },
    limits: { timeoutMs: 60_000 },
  };
  const actionDefinition = {
    capabilityId: "metadata.read",
    version: 1,
    title: "Read metadata",
    handler: { id: "metadata.read", version: 1 },
    effect: "read" as const,
    retry: { maxAttempts: 1 },
    access: {
      runPurposes: ["manual", "evaluation"] as const,
      evaluationModes: ["isolated", "real_provider"] as const,
      requiresTrustedContext: true,
    },
    profile: { requirement: "forbidden" as const },
    inputSources: [],
    inputSchema: EMPTY_OBJECT_SCHEMA,
    outputSchema: EMPTY_OBJECT_SCHEMA,
  };
  const resolvedAction: WorkflowResolvedActionSnapshot = {
    capability: { ...actionDefinition, digest: digest(actionDefinition) },
    context: {
      hostId: "host-1",
      contextId: "context-1",
      contextRevisionId: "revision-1",
    },
    runPurpose: "manual",
  };
  const unsigned = {
    versionDigest: digest(version),
    execution: request.execution,
    runPurpose: "manual" as const,
    resolvedExecutions: { agent: resolvedAgent },
    resolvedActions: { action: resolvedAction },
  };
  const frozen: WorkflowInvocationFrozenResolutionPack = {
    ...unsigned,
    digest: workflowInvocationFrozenResolutionDigest(unsigned),
  };
  return { version, request, frozen };
}

function resign(
  version: WorkflowExecutionVersionSnapshot,
  frozen: WorkflowInvocationFrozenResolutionPack,
): WorkflowInvocationFrozenResolutionPack {
  const unsigned = {
    versionDigest: digest(version),
    execution: frozen.execution,
    runPurpose: frozen.runPurpose,
    ...(frozen.evaluationMode ? { evaluationMode: frozen.evaluationMode } : {}),
    resolvedExecutions: frozen.resolvedExecutions,
    resolvedActions: frozen.resolvedActions,
  };
  return { ...unsigned, digest: workflowInvocationFrozenResolutionDigest(unsigned) };
}

describe("workflow invocation prepared snapshot builder", () => {
  test("builds scheduler-compatible prepared bytes from frozen resolution and dynamic inputs", () => {
    const { version, request, frozen } = fixture();
    const first = buildWorkflowInvocationPreparedSnapshot({ request, version, frozen });
    const secondRequest = { ...request, inputs: { message: "second" } };
    const second = buildWorkflowInvocationPreparedSnapshot({
      request: secondRequest,
      version,
      frozen,
    });

    expect(first.versionDigest).toBe(digest(version));
    expect(first.resolvedExecutions).toBe(frozen.resolvedExecutions);
    expect(first.resolvedActions).toBe(frozen.resolvedActions);
    expect(first.requestDigest).toBe(digest(request));
    expect(second.requestDigest).toBe(digest(secondRequest));
    expect(second.requestDigest).not.toBe(first.requestDigest);
    expect(second.versionDigest).toBe(first.versionDigest);
  });

  test("rejects a frozen pack whose exact digest no longer matches", () => {
    const { version, request, frozen } = fixture();
    expect(() =>
      buildWorkflowInvocationPreparedSnapshot({
        request,
        version,
        frozen: { ...frozen, runPurpose: "external_event" },
      }),
    ).toThrow(/exact digest/u);
  });

  test("requires the exact inherited execution selection and pinned child version", () => {
    const { version, request, frozen } = fixture();
    expect(() =>
      buildWorkflowInvocationPreparedSnapshot({
        request: {
          ...request,
          execution: { ...request.execution, contextRevisionId: "mutable-later-revision" },
        },
        version,
        frozen,
      }),
    ).toThrow(/inherited execution selection/u);
    expect(() =>
      buildWorkflowInvocationPreparedSnapshot({
        request: { ...request, version: 4 },
        version,
        frozen,
      }),
    ).toThrow(/retained version/u);
  });

  test("validates actual child inputs against the retained workflow boundary", () => {
    const { version, request, frozen } = fixture();
    expect(() =>
      buildWorkflowInvocationPreparedSnapshot({
        request: { ...request, inputs: {} },
        version,
        frozen,
      }),
    ).toThrow(/workflow boundary/u);
    expect(() =>
      buildWorkflowInvocationPreparedSnapshot({
        request: { ...request, inputs: { message: "ok", extra: true } },
        version,
        frozen,
      }),
    ).toThrow(/workflow boundary/u);
  });

  test("refuses missing, extra, or drifted retained step resolutions even when re-signed", () => {
    const { version, request, frozen } = fixture();
    const missingUnsigned = { ...frozen, resolvedExecutions: {} };
    const { digest: _missingDigest, ...missingPack } = missingUnsigned;
    expect(() =>
      buildWorkflowInvocationPreparedSnapshot({
        request,
        version,
        frozen: {
          ...missingUnsigned,
          digest: workflowInvocationFrozenResolutionDigest(missingPack),
        },
      }),
    ).toThrow(/keys do not exactly match/u);

    const driftedAgent = {
      ...frozen.resolvedExecutions.agent!,
      providerTransport: "claude-sdk",
    };
    const driftedUnsigned = {
      ...frozen,
      resolvedExecutions: { agent: driftedAgent },
    };
    const { digest: _driftedDigest, ...driftedPack } = driftedUnsigned;
    expect(() =>
      buildWorkflowInvocationPreparedSnapshot({
        request,
        version,
        frozen: {
          ...driftedUnsigned,
          digest: workflowInvocationFrozenResolutionDigest(driftedPack),
        },
      }),
    ).toThrow(/retained execution binding|retained authority/u);
  });

  test("refuses retained version bytes whose executable identity was rewritten", () => {
    const { version, request, frozen } = fixture();
    const alteredVersion = {
      ...version,
      executable: { ...version.executable, title: "Rewritten after root admission" },
    };
    expect(() =>
      buildWorkflowInvocationPreparedSnapshot({
        request,
        version: alteredVersion,
        frozen,
      }),
    ).toThrow(/exact digest|immutable snapshot/u);
  });

  test("accepts a real-shaped pinned profile digest that cannot be recomputed from its reference", () => {
    const { version, request, frozen } = fixture();
    const agent = version.executable.steps[0]!;
    if (agent.kind !== "agent") throw new Error("fixture");
    const executable = {
      ...version.executable,
      steps: [
        {
          ...agent,
          execution: {
            ...agent.execution,
            profileId: "codex-readonly",
            profile: { id: "codex-readonly", version: 3 },
          },
        },
        ...version.executable.steps.slice(1),
      ],
    };
    const pinnedVersion = {
      ...version,
      digest: workflowExecutableDigest(executable),
      executableSnapshot: canonicalWorkflowJson(executable),
      executable,
    };
    const pinnedFrozen = resign(pinnedVersion, {
      ...frozen,
      resolvedExecutions: {
        agent: {
          ...frozen.resolvedExecutions.agent!,
          profileId: "codex-readonly",
          profile: { id: "codex-readonly", version: 3 },
          profileDigest: "b".repeat(64),
          model: "gpt-6-astra",
        },
      },
    });

    expect(
      buildWorkflowInvocationPreparedSnapshot({
        request,
        version: pinnedVersion,
        frozen: pinnedFrozen,
      }),
    ).toMatchObject({ versionDigest: digest(pinnedVersion) });
  });

  test("accepts a retained authored filesystem context distinct from the inherited default", () => {
    const { version, request, frozen } = fixture();
    const agent = version.executable.steps[0]!;
    if (agent.kind !== "agent") throw new Error("fixture");
    const executable = {
      ...version.executable,
      steps: [
        {
          ...agent,
          execution: {
            ...agent.execution,
            context: {
              kind: "filesystem_context" as const,
              contextId: "authored-context",
              revisionId: "authored-revision",
            },
          },
        },
        ...version.executable.steps.slice(1),
      ],
    };
    const authoredVersion = {
      ...version,
      digest: workflowExecutableDigest(executable),
      executableSnapshot: canonicalWorkflowJson(executable),
      executable,
    };
    const authoredFrozen = resign(authoredVersion, {
      ...frozen,
      resolvedExecutions: {
        agent: {
          ...frozen.resolvedExecutions.agent!,
          contextId: "authored-context",
          contextRevisionId: "authored-revision",
        },
      },
    });

    expect(
      buildWorkflowInvocationPreparedSnapshot({
        request,
        version: authoredVersion,
        frozen: authoredFrozen,
      }),
    ).toMatchObject({ versionDigest: digest(authoredVersion) });
  });
});
