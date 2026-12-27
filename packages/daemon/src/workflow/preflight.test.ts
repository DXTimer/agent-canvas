import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  canonicalWorkflowJson,
  type ProviderInstanceRecord,
  type WorkflowDraft,
  type WorkflowExecutionProfile,
} from "@agent-canvas/shared";
import { workflowExecutionProfileDigest } from "./execution-profile-store";
import { preflightStandaloneWorkflowDraft } from "./preflight";

const T0 = "2026-09-09T03:00:00.000Z";

function provider(overrides: Partial<ProviderInstanceRecord> = {}): ProviderInstanceRecord {
  return {
    id: "codex-app-server",
    hostId: "local",
    kind: "codex-cli",
    transport: "codex-app-server",
    label: "Codex app server",
    config: {},
    enabled: true,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function profile(
  sourceProvider = provider(),
  overrides: Partial<WorkflowExecutionProfile> = {},
): WorkflowExecutionProfile {
  const core = {
    id: "journey-astra-readonly",
    version: 1,
    title: "Journey Astra read-only",
    providerInstanceId: sourceProvider.id,
    providerTransport: sourceProvider.transport,
    providerConfigDigest: createHash("sha256")
      .update(canonicalWorkflowJson(sourceProvider.config))
      .digest("hex"),
    runtimeAdapter: sourceProvider.kind,
    runtimeMode: "approval-required" as const,
    model: "gpt-6-astra",
  };
  return {
    ...core,
    digest: workflowExecutionProfileDigest(core),
    createdBy: { kind: "human", id: "operator" },
    createdAt: T0,
    ...overrides,
  };
}

function draft(options: { explicit?: boolean; profileId?: string } = {}): WorkflowDraft {
  const profileId = options.profileId ?? "journey-astra-readonly";
  return {
    workflowId: "journey",
    revision: 1,
    layoutRevision: 1,
    executable: {
      documentSchemaVersion: 1,
      title: "Continuous journey",
      triggers: [{ id: "manual", kind: "manual" }],
      inputs: [],
      outputs: [],
      steps: [
        {
          id: "analyze",
          kind: "agent",
          title: "Analyze",
          dependsOn: [],
          dependencyJoin: "all",
          inputPorts: [],
          outputPorts: [],
          objective: "Analyze the repository",
          execution: {
            profileId,
            ...(options.explicit === false ? {} : { profile: { id: profileId, version: 1 } }),
            context: { kind: "run_default" },
            capabilityReferences: [],
            skillReferences: [],
            mcpReferences: [],
            authority: { mode: "read_only" },
            limits: {},
            resultContract: { acceptance: "capture_only" },
          },
        },
      ],
      dataBindings: [],
      policies: { failureMode: "fail_fast" },
    },
    layout: { steps: [], groups: [] },
    createdAt: T0,
    updatedAt: T0,
  };
}

function preflight(options: {
  draft?: WorkflowDraft;
  profiles?: readonly WorkflowExecutionProfile[];
  providers?: readonly ProviderInstanceRecord[];
  withProfileStore?: boolean;
}) {
  const providers = options.providers ?? [provider()];
  const profiles = options.profiles ?? [profile(providers[0])];
  return preflightStandaloneWorkflowDraft({
    draft: options.draft ?? draft(),
    hostId: "local",
    providerInstances: providers,
    contexts: [],
    ...(options.withProfileStore === false
      ? {}
      : {
          executionProfiles: {
            get: (id: string, version: number) =>
              profiles.find((candidate) => candidate.id === id && candidate.version === version),
          },
        }),
  });
}

describe("standalone workflow activation profile preflight", () => {
  test("resolves an explicit immutable profile whose id differs from its provider", () => {
    const issues = preflight({});
    expect(issues).toEqual([]);
  });

  test.each([
    {
      name: "missing profile version",
      profiles: [] as WorkflowExecutionProfile[],
      providers: [provider()],
      message: "journey-astra-readonly@1 is unavailable",
    },
    {
      name: "disabled pinned provider",
      profiles: [profile()],
      providers: [provider({ enabled: false })],
      message: "Enabled workflow provider codex-app-server is unavailable",
    },
    {
      name: "provider configuration drift",
      profiles: [profile()],
      providers: [provider({ config: { changed: true } })],
      message: "provider configuration drifted",
    },
  ])("fails closed with an actionable issue for $name", ({ profiles, providers, message }) => {
    const issues = preflight({ profiles, providers });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: "agent_profile_unavailable",
      path: "executable.steps[0].execution.profile",
      severity: "error",
    });
    expect(issues[0]?.message).toContain(message);
  });

  test("never falls back from an explicit profile to a same-named provider", () => {
    const sameNamedProvider = provider({ id: "journey-astra-readonly" });
    const issues = preflight({
      profiles: [],
      providers: [sameNamedProvider],
    });
    expect(issues).toEqual([
      expect.objectContaining({
        code: "agent_profile_unavailable",
        path: "executable.steps[0].execution.profile",
        message: expect.stringContaining(
          "Workflow execution profile journey-astra-readonly@1 is unavailable",
        ),
      }),
    ]);
  });

  test("preserves legacy profileId-only provider lookup behavior", () => {
    const legacy = draft({ explicit: false, profileId: "legacy-provider" });
    expect(
      preflight({
        draft: legacy,
        providers: [provider({ id: "legacy-provider" })],
        profiles: [],
        withProfileStore: false,
      }),
    ).toEqual([]);
    expect(
      preflight({ draft: legacy, providers: [], profiles: [], withProfileStore: false }),
    ).toEqual([
      expect.objectContaining({
        code: "agent_profile_unavailable",
        path: "executable.steps[0].execution.profileId",
      }),
    ]);
  });

  test("rejects an explicit profile whose resolved provider belongs to another host", () => {
    const remoteProvider = provider({ hostId: "remote" });
    const issues = preflight({ profiles: [profile(remoteProvider)], providers: [remoteProvider] });
    expect(issues).toEqual([
      expect.objectContaining({
        code: "agent_profile_unavailable",
        path: "executable.steps[0].execution.profile",
        message: expect.stringContaining("not available on host local"),
      }),
    ]);
  });
});
