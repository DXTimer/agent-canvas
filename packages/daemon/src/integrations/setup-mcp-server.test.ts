import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type {
  AgentWorkOrchestration,
  IntegrationSetupOrchestration,
  WorkflowAuthoringOrchestration,
  WorkflowImprovementOrchestration,
} from "./setup-mcp-server";
import { createIntegrationSetupMcpServer } from "./setup-mcp-server";

const AT = "2026-07-18T15:00:00.000Z";

test("generic webhook MCP status, diagnostics, and repair mirror the poller-aware surface", async () => {
  const calls: string[] = [];
  const service = {
    status: () => ({ object: "canvas_trigger_runtime_status", lastError: "poll failed" }),
    repair: async () => ({ repaired: false }),
  } as never;
  const poller = {
    status: () => ({
      running: false,
      activeSources: 1,
      lastError: "herald failed",
      backoffUntil: AT,
      nextAttemptAt: AT,
      configRevisions: [{ sourceId: "source-1", revision: 3 }],
    }),
    repair: async () => {
      calls.push("poller.repair");
      return { repaired: true, processed: 1 };
    },
  } as never;
  const server = createIntegrationSetupMcpServer({
    orchestration: {} as IntegrationSetupOrchestration,
    genericWebhook: {
      service,
      poller,
      authorize: (operation) => {
        calls.push(operation);
        return { sessionId: "session-1" };
      },
    },
  });
  const client = new Client({ name: "generic-webhook-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const status = await client.callTool({ name: "generic_webhook_status", arguments: {} });
  const diagnostics = await client.callTool({
    name: "generic_webhook_diagnostics",
    arguments: {},
  });
  const repair = await client.callTool({ name: "generic_webhook_repair", arguments: {} });
  const textContent = (value: unknown) =>
    String(
      ((value as { content?: readonly unknown[] }).content?.[0] as { text?: string } | undefined)
        ?.text,
    );
  const statusValue = JSON.parse(textContent(status));
  const diagnosticsValue = JSON.parse(textContent(diagnostics));
  expect(statusValue.poller.nextAttemptAt).toBe(AT);
  expect(statusValue.poller.configRevisions).toEqual([{ sourceId: "source-1", revision: 3 }]);
  expect(diagnosticsValue).toMatchObject({
    object: "canvas_trigger_runtime_status",
    diagnostics: true,
    poller: statusValue.poller,
  });
  expect(JSON.parse(textContent(repair))).toEqual({ repaired: true, processed: 1 });
  expect(calls).toEqual([
    "generic_webhook.read",
    "generic_webhook.read",
    "generic_webhook.write",
    "poller.repair",
  ]);
  await Promise.all([client.close(), server.close()]);
});

test("authenticated MCP exposes Herald source management through the supported service", async () => {
  const calls: string[] = [];
  const source = { source: { id: "source-1", status: "disabled" } };
  const management = {
    list: () => ({ sources: [source.source] }),
    read: (sourceId: string) => {
      calls.push(`read:${sourceId}`);
      return source;
    },
    bootstrap: (request: unknown) => {
      calls.push(
        `bootstrap:${String((request as { credentialRefSelector: string }).credentialRefSelector)}`,
      );
      return source;
    },
    updateConfig: (sourceId: string) => {
      calls.push(`update:${sourceId}`);
      return source;
    },
    check: async (sourceId: string) => {
      calls.push(`check:${sourceId}`);
      return source;
    },
    setStatus: (sourceId: string) => {
      calls.push(`status:${sourceId}`);
      return source;
    },
    bind: (sourceId: string) => {
      calls.push(`bind:${sourceId}`);
      return { ...source, bindingId: "binding-1" };
    },
  } as never;
  const server = createIntegrationSetupMcpServer({
    orchestration: {} as IntegrationSetupOrchestration,
    genericWebhook: {
      service: {
        status: () => ({}),
        repair: async () => ({}),
      } as never,
      heraldManagement: management,
      authorize: (operation) => {
        calls.push(operation);
        return { sessionId: "session-1" };
      },
    },
  });
  const client = new Client({ name: "herald-source-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const key = { kid: `hak_${"a".repeat(64)}`, keyVersion: 1, publicKey: "A".repeat(43) };
  const request = {
    integrationId: "github-codex-accept-e",
    queue: {
      serviceInstanceId: "service-1",
      customerId: "customer-1",
      endpointName: "issues",
      incarnation: "inc-1",
    },
    repositoryId: "123",
    dataUrl: "https://herald.example",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: "service-1",
    pinnedAudience: "issues",
    pinnedRingRevision: 1,
    pinnedAssertionKeys: [key],
  };
  await client.callTool({ name: "herald_source_list", arguments: {} });
  await client.callTool({ name: "herald_source_get", arguments: { sourceId: "source-1" } });
  await client.callTool({ name: "herald_source_bootstrap", arguments: { request } });
  await client.callTool({
    name: "herald_source_update_config",
    arguments: {
      sourceId: "source-1",
      request: {
        expectedSourceRevision: 1,
        dataUrl: request.dataUrl,
        credentialRefSelector: request.credentialRefSelector,
        pinnedServiceInstanceId: request.pinnedServiceInstanceId,
        pinnedAudience: request.pinnedAudience,
        pinnedRingRevision: request.pinnedRingRevision,
        pinnedAssertionKeys: request.pinnedAssertionKeys,
      },
    },
  });
  await client.callTool({ name: "herald_source_check", arguments: { sourceId: "source-1" } });
  await client.callTool({
    name: "herald_source_set_status",
    arguments: { sourceId: "source-1", request: { expectedSourceRevision: 1, status: "active" } },
  });
  await client.callTool({
    name: "herald_source_bind",
    arguments: {
      sourceId: "source-1",
      request: {
        expectedSourceRevision: 1,
        workflowId: "workflow-1",
        workflowVersion: 1,
        triggerId: "trigger-1",
        inputMapping: [
          { fieldId: "action", inputId: "action" },
          { fieldId: "repositoryId", inputId: "repositoryId" },
          { fieldId: "issueId", inputId: "issueId" },
          { fieldId: "issueNumber", inputId: "issueNumber" },
        ],
      },
    },
  });
  expect(calls).toEqual([
    "generic_webhook.read",
    "generic_webhook.read",
    "read:source-1",
    "generic_webhook.write",
    "bootstrap:keychain:herald",
    "generic_webhook.write",
    "update:source-1",
    "generic_webhook.read",
    "check:source-1",
    "generic_webhook.write",
    "status:source-1",
    "generic_webhook.write",
    "bind:source-1",
  ]);
  await Promise.all([client.close(), server.close()]);
});

test("authenticated improvement MCP derives the authoring actor and rejects forged fields", async () => {
  const authorizations: string[] = [];
  const calls: unknown[] = [];
  const improvement = {
    resolveSources: (workflowId, request, actor) => {
      calls.push({ operation: "resolve", workflowId, request, actor });
      return { snapshot: { id: "snapshot-1" } };
    },
    submitProposal: (workflowId, request, actor) => {
      calls.push({ operation: "submit", workflowId, request, actor });
      return { proposal: { id: "proposal-1" }, evaluationCases: [] };
    },
    startEvaluation: (workflowId, proposalId, request, actor) => {
      calls.push({ operation: "start-evaluation", workflowId, proposalId, request, actor });
      return { job: { id: "evaluation-1", state: "running" } };
    },
    getEvaluation: (workflowId, proposalId, evaluationId, actor) => {
      calls.push({ operation: "get-evaluation", workflowId, proposalId, evaluationId, actor });
      return { job: { id: evaluationId, state: "running" } };
    },
    reconcileEvaluation: (workflowId, proposalId, evaluationId, actor) => {
      calls.push({
        operation: "reconcile-evaluation",
        workflowId,
        proposalId,
        evaluationId,
        actor,
      });
      return { job: { id: evaluationId, state: "completed" } };
    },
  } satisfies WorkflowImprovementOrchestration;
  const server = createIntegrationSetupMcpServer({
    orchestration: {} as IntegrationSetupOrchestration,
    workflowImprovement: {
      orchestration: improvement,
      authorize: (operation) => {
        authorizations.push(operation);
        return { sessionId: "author-session" };
      },
    },
  });
  const client = new Client({ name: "workflow-improvement-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  await client.callTool({
    name: "resolve_workflow_improvement_sources",
    arguments: {
      workflowId: "summary",
      request: { selections: [{ kind: "session", sessionId: "prior-session" }] },
    },
  });
  await client.callTool({
    name: "submit_workflow_improvement_proposal",
    arguments: {
      workflowId: "summary",
      request: {
        baseDraftRevision: 1,
        baseLayoutRevision: 2,
        sourceSnapshotIds: ["snapshot-1"],
        mutations: [
          { type: "replace_policies", policies: { failureMode: "continue_independent" } },
        ],
        rationale: "Observed fewer unnecessary cancellations.",
        evaluationCases: [
          {
            id: "summary-quality",
            revision: 1,
            title: "Produces an acceptable summary",
            inputs: {},
            expected: { accepted: true },
            sourceSnapshotIds: ["snapshot-1"],
          },
        ],
      },
    },
  });
  await client.callTool({
    name: "start_workflow_improvement_evaluation",
    arguments: {
      workflowId: "summary",
      proposalId: "proposal-1",
      request: {
        mode: "recorded_replay",
        caseId: "summary-quality",
        caseRevision: 1,
        sourceRunId: "run-1",
        idempotencyKey: "evaluation-request-1",
      },
    },
  });
  await client.callTool({
    name: "get_workflow_improvement_evaluation",
    arguments: {
      workflowId: "summary",
      proposalId: "proposal-1",
      evaluationId: "evaluation-1",
    },
  });
  await client.callTool({
    name: "reconcile_workflow_improvement_evaluation",
    arguments: {
      workflowId: "summary",
      proposalId: "proposal-1",
      evaluationId: "evaluation-1",
    },
  });
  expect(authorizations).toEqual([
    "workflow.read",
    "workflow.mutate",
    "workflow.mutate",
    "workflow.read",
    "workflow.mutate",
  ]);
  expect(calls).toEqual([
    {
      operation: "resolve",
      workflowId: "summary",
      request: { selections: [{ kind: "session", sessionId: "prior-session" }] },
      actor: { kind: "agent", id: "author-session" },
    },
    expect.objectContaining({
      operation: "submit",
      workflowId: "summary",
      actor: { kind: "agent", id: "author-session" },
    }),
    expect.objectContaining({
      operation: "start-evaluation",
      actor: { kind: "agent", id: "author-session" },
    }),
    expect.objectContaining({
      operation: "get-evaluation",
      actor: { kind: "agent", id: "author-session" },
    }),
    expect.objectContaining({
      operation: "reconcile-evaluation",
      actor: { kind: "agent", id: "author-session" },
    }),
  ]);

  const forged = await client.callTool({
    name: "submit_workflow_improvement_proposal",
    arguments: {
      workflowId: "summary",
      request: {
        baseDraftRevision: 1,
        baseLayoutRevision: 2,
        sourceSnapshotIds: ["snapshot-1"],
        mutations: [
          { type: "replace_policies", policies: { failureMode: "continue_independent" } },
        ],
        rationale: "forged",
        evaluationCases: [
          {
            id: "summary-quality",
            revision: 1,
            title: "Produces an acceptable summary",
            inputs: {},
            expected: { accepted: true },
            sourceSnapshotIds: ["snapshot-1"],
          },
        ],
        actor: { kind: "system", id: "forged" },
        structuralDiff: {},
      },
    },
  });
  expect(forged.isError).toBe(true);
  expect(calls).toHaveLength(5);
  await Promise.all([client.close(), server.close()]);
});

test("setup MCP plans and requests human authorization without accepting credentials", async () => {
  const calls: Array<{ operation: string; value: unknown }> = [];
  const orchestration = {
    snapshot: async (hostId) => {
      calls.push({ operation: "snapshot", value: hostId });
      return { hostId: hostId ?? "local-host", definitions: [], instances: [], setupPlans: [] };
    },
    proposeSetup: async (request) => {
      calls.push({ operation: "propose", value: request });
      return {
        id: "plan-1",
        objective: request.objective,
        definitionId: request.definitionId,
        definitionVersion: 1,
        instanceLabel: request.instanceLabel,
        hostId: request.hostId ?? "local-host",
        routeId: request.routeId ?? "native",
        routeKind: request.routeKind ?? "native",
        runtimeAdapters: request.runtimeAdapters ?? ["codex"],
        capabilityProfileIds: request.capabilityProfileIds,
        authorizationProfileIds: ["task-token"],
        config: request.config,
        requestSurface: request.requestSurface,
        status: "proposed",
        blockers: ["human_authorization_required"],
        createdAt: AT,
        updatedAt: AT,
      };
    },
    requestAuthorization: async (setupPlanId, hostId) => {
      calls.push({ operation: "request", value: { setupPlanId, hostId } });
      return {
        request: {
          id: "request-1",
          setupPlanId,
          requirementIds: [],
          requestSurface: "agent_mcp_api",
          state: "awaiting_user",
          expiresAt: AT,
          createdAt: AT,
          updatedAt: AT,
        },
        requirements: [],
      };
    },
    getAuthorizationRequest: async () => undefined,
    requestManagedCliInstallation: async (setupPlanId, hostId) => {
      calls.push({ operation: "install-request", value: { setupPlanId, hostId } });
      return {
        id: "installation-1",
        setupPlanId,
        hostId: hostId ?? "local-host",
        planDigest: "a".repeat(64),
        state: "awaiting_user" as const,
        requestedAt: AT,
        updatedAt: AT,
      };
    },
    getManagedCliInstallation: async (requestId, hostId) => {
      calls.push({ operation: "install-status", value: { requestId, hostId } });
      return undefined;
    },
    verify: async () => {
      throw new Error("not used");
    },
  } satisfies IntegrationSetupOrchestration;
  const server = createIntegrationSetupMcpServer({ orchestration });
  const client = new Client({ name: "setup-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
    "list_integration_catalog",
    "propose_integration_setup",
    "request_managed_cli_installation",
    "get_managed_cli_installation",
    "request_integration_authorization",
    "get_integration_authorization",
    "verify_integration_route",
  ]);
  const proposed = await client.callTool({
    name: "propose_integration_setup",
    arguments: {
      objective: "Read task-scoped logs",
      definitionId: "better-stack",
      instanceLabel: "Incident logs",
      hostId: "connector-host",
      capabilityProfileIds: ["read-logs"],
      config: { teamId: "team-1" },
    },
  });
  expect(JSON.stringify(proposed)).not.toMatch(/password|api[_-]?token|authorization.*value/i);
  expect(calls[0]).toMatchObject({
    operation: "propose",
    value: { requestSurface: "agent_mcp_api", hostId: "connector-host" },
  });

  await client.callTool({
    name: "request_managed_cli_installation",
    arguments: { setupPlanId: "plan-1", hostId: "connector-host" },
  });
  expect(calls[1]).toEqual({
    operation: "install-request",
    value: { setupPlanId: "plan-1", hostId: "connector-host" },
  });

  await client.callTool({
    name: "request_integration_authorization",
    arguments: { setupPlanId: "plan-1", hostId: "connector-host" },
  });
  expect(calls[2]).toEqual({
    operation: "request",
    value: { setupPlanId: "plan-1", hostId: "connector-host" },
  });

  const rejected = await client.callTool({
    name: "propose_integration_setup",
    arguments: {
      objective: "Unsafe",
      definitionId: "better-stack",
      instanceLabel: "Unsafe",
      capabilityProfileIds: ["read-logs"],
      config: { teamId: "team-1" },
      credential: "must-not-be-accepted",
    },
  });
  expect(rejected.isError).toBe(true);
  expect(calls).toHaveLength(3);

  await Promise.all([client.close(), server.close()]);
});

test("setup MCP proposes structured credential stores without accepting bootstrap credentials", async () => {
  const proposals: unknown[] = [];
  const orchestration = {
    snapshot: async () => ({ hostId: "host-1", definitions: [], instances: [], setupPlans: [] }),
    proposeSetup: async () => {
      throw new Error("not used");
    },
    requestAuthorization: async () => {
      throw new Error("not used");
    },
    getAuthorizationRequest: async () => undefined,
    requestManagedCliInstallation: async () => {
      throw new Error("not used");
    },
    getManagedCliInstallation: async () => undefined,
    verify: async () => {
      throw new Error("not used");
    },
  } as unknown as IntegrationSetupOrchestration;
  const profile = {
    id: "infisical-default",
    kind: "infisical" as const,
    hostId: "host-1",
    state: "awaiting_user" as const,
    apiUrl: "https://app.infisical.com/api",
    projectId: "project-1",
    environment: "prod",
    secretPath: "/agent-canvas",
    bootstrap: "device_secret" as const,
    createdAt: AT,
    updatedAt: AT,
  };
  const review = {
    profile,
    request: {
      id: "backend-request-1",
      profileId: profile.id,
      hostId: profile.hostId,
      state: "awaiting_user" as const,
      requestSurface: "agent_mcp" as const,
      expiresAt: AT,
      createdAt: AT,
      updatedAt: AT,
    },
    fields: [
      { id: "clientId" as const, label: "Machine identity client ID", secret: false },
      { id: "clientSecret" as const, label: "Machine identity client secret", secret: true },
    ],
  };
  const server = createIntegrationSetupMcpServer({
    orchestration,
    credentialBackends: {
      listProfiles: () => [profile],
      propose: (request) => {
        proposals.push(request);
        return review;
      },
      review: () => review,
    },
  });
  const client = new Client({ name: "credential-backend-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  expect(tools).toContain("propose_credential_backend");
  expect(tools).toContain("get_credential_backend_setup");
  const listed = await client.callTool({ name: "list_credential_backends", arguments: {} });
  expect(JSON.stringify(listed)).not.toContain(profile.projectId);
  expect(JSON.stringify(listed)).not.toContain(profile.secretPath);
  const result = await client.callTool({
    name: "propose_credential_backend",
    arguments: {
      profileId: profile.id,
      hostId: profile.hostId,
      apiUrl: profile.apiUrl,
      projectId: profile.projectId,
      environment: profile.environment,
      secretPath: profile.secretPath,
    },
  });
  expect(proposals).toEqual([
    {
      profileId: profile.id,
      hostId: profile.hostId,
      apiUrl: profile.apiUrl,
      projectId: profile.projectId,
      environment: profile.environment,
      secretPath: profile.secretPath,
      kind: "infisical",
      requestSurface: "agent_mcp",
    },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/must-not-be-accepted|machine-id-secret/i);

  const rejected = await client.callTool({
    name: "propose_credential_backend",
    arguments: {
      profileId: profile.id,
      hostId: profile.hostId,
      apiUrl: profile.apiUrl,
      projectId: profile.projectId,
      environment: profile.environment,
      secretPath: profile.secretPath,
      clientSecret: "must-not-be-accepted",
    },
  });
  expect(rejected.isError).toBe(true);
  expect(proposals).toHaveLength(1);

  await Promise.all([client.close(), server.close()]);
});

test("authenticated setup MCP exposes bounded work tools with per-call authorization", async () => {
  const authorizations: string[] = [];
  const workCalls: unknown[] = [];
  const setup = {
    snapshot: async () => ({ hostId: "host-1", definitions: [], instances: [], setupPlans: [] }),
    proposeSetup: async () => {
      throw new Error("not used");
    },
    requestAuthorization: async () => {
      throw new Error("not used");
    },
    getAuthorizationRequest: async () => undefined,
    requestManagedCliInstallation: async () => {
      throw new Error("not used");
    },
    getManagedCliInstallation: async () => undefined,
    verify: async () => {
      throw new Error("not used");
    },
  } as unknown as IntegrationSetupOrchestration;
  const work = {
    listRuns: (sessionId) => {
      workCalls.push({ operation: "list", sessionId });
      return [];
    },
    getRun: () => ({ id: "run-1" }) as never,
    getDependencyHealth: () => ({ runId: "run-1", state: "ready", issues: [], checkedAt: AT }),
    start: async (sessionId, request) => {
      workCalls.push({ operation: "start", sessionId, request });
      return { run: { id: "run-2", createdBy: `agent-session:${sessionId}` } };
    },
    continueRun: async () => ({ ok: true }),
    rerun: async () => ({ ok: true }),
    reproduce: async () => ({ ok: true }),
    listOutputs: () => [],
    captureOutput: async (sessionId, runId, request) => {
      workCalls.push({ operation: "capture-output", sessionId, runId, request });
      return { output: { id: "output-1", runId } };
    },
  } satisfies AgentWorkOrchestration;
  const server = createIntegrationSetupMcpServer({
    orchestration: setup,
    agentWork: {
      orchestration: work,
      authorize: (operation) => {
        authorizations.push(operation);
        return { sessionId: "caller-session" };
      },
    },
  });
  const client = new Client({ name: "work-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  expect(tools).toContain("start_context_work");
  expect(tools).toContain("reproduce_context_work");
  expect(tools).not.toContain("list_context_work_templates");
  await client.callTool({ name: "list_context_work_runs", arguments: {} });
  await client.callTool({
    name: "start_context_work",
    arguments: {
      objective: "Inspect pinned evidence",
      prompt: "Inspect it.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
      contextPackageId: "package-1",
    },
  });
  await client.callTool({
    name: "capture_context_work_output",
    arguments: {
      runId: "run-2",
      kind: "report",
      title: "Captured report",
      content: "Verified result",
      mediaType: "text/markdown",
      metadata: { source: "agent" },
    },
  });
  expect(authorizations).toEqual(["work.read", "work.start", "work.output"]);
  expect(workCalls).toEqual([
    { operation: "list", sessionId: "caller-session" },
    {
      operation: "start",
      sessionId: "caller-session",
      request: {
        objective: "Inspect pinned evidence",
        prompt: "Inspect it.",
        runtimeAdapter: "codex-cli",
        contextMode: "pinned",
        contextPackageId: "package-1",
      },
    },
    {
      operation: "capture-output",
      sessionId: "caller-session",
      runId: "run-2",
      request: {
        kind: "report",
        title: "Captured report",
        content: "Verified result",
        mediaType: "text/markdown",
        metadata: { source: "agent" },
      },
    },
  ]);

  const rejected = await client.callTool({
    name: "start_context_work",
    arguments: {
      objective: "Unsafe",
      prompt: "Unsafe",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
      apiToken: "not-accepted",
    },
  });
  expect(rejected.isError).toBe(true);
  expect(authorizations).toHaveLength(3);

  await Promise.all([client.close(), server.close()]);
});

test("authenticated setup MCP attributes standalone draft mutations to the owning session", async () => {
  const authorizations: string[] = [];
  const calls: unknown[] = [];
  const setup = {
    snapshot: async () => ({ hostId: "host-1", definitions: [], instances: [], setupPlans: [] }),
    proposeSetup: async () => {
      throw new Error("not used");
    },
    requestAuthorization: async () => {
      throw new Error("not used");
    },
    getAuthorizationRequest: async () => undefined,
    requestManagedCliInstallation: async () => {
      throw new Error("not used");
    },
    getManagedCliInstallation: async () => undefined,
    verify: async () => {
      throw new Error("not used");
    },
  } as unknown as IntegrationSetupOrchestration;
  const authoring = {
    listStandaloneWorkflows: () => ({ workflows: [] }),
    getStandaloneWorkflow: () => ({ workflow: { id: "wf-1" }, draft: { revision: 2 } }) as never,
    createStandaloneWorkflow: (request, actor) => {
      calls.push({ operation: "create", request, actor });
      return { ok: true };
    },
    mutateStandaloneWorkflowDraft: (workflowId, request, actor) => {
      calls.push({ operation: "mutate", workflowId, request, actor });
      return { ok: true };
    },
    undoStandaloneWorkflowDraft: (workflowId, request, actor) => {
      calls.push({ operation: "undo", workflowId, request, actor });
      return { ok: true };
    },
  } satisfies WorkflowAuthoringOrchestration;
  const server = createIntegrationSetupMcpServer({
    orchestration: setup,
    workflowAuthoring: {
      orchestration: authoring,
      authorize: (operation) => {
        authorizations.push(operation);
        return { sessionId: "session-author" };
      },
    },
  });
  const client = new Client({ name: "workflow-authoring-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
    "mutate_standalone_workflow",
  );
  await client.callTool({ name: "get_standalone_workflow", arguments: { workflowId: "wf-1" } });
  await client.callTool({
    name: "undo_standalone_workflow_mutation",
    arguments: {
      workflowId: "wf-1",
      expectedRevision: 2,
      expectedLayoutRevision: 4,
      clientMutationId: "mutation-1",
    },
  });
  expect(authorizations).toEqual(["workflow.read", "workflow.mutate"]);
  expect(calls).toEqual([
    {
      operation: "undo",
      workflowId: "wf-1",
      request: {
        expectedRevision: 2,
        expectedLayoutRevision: 4,
        clientMutationId: "mutation-1",
      },
      actor: { kind: "agent", id: "session-author" },
    },
  ]);

  const rejected = await client.callTool({
    name: "undo_standalone_workflow_mutation",
    arguments: {
      workflowId: "wf-1",
      expectedRevision: 2,
      expectedLayoutRevision: 4,
      clientMutationId: "mutation-2",
      actor: { kind: "system", id: "forged" },
    },
  });
  expect(rejected.isError).toBe(true);
  expect(calls).toHaveLength(1);

  await Promise.all([client.close(), server.close()]);
});

test("authenticated setup MCP exposes native source tools only through exact source operations", async () => {
  const authorizations: string[] = [];
  const calls: unknown[] = [];
  const setup = {
    snapshot: async () => ({ hostId: "host-1", definitions: [], instances: [], setupPlans: [] }),
  } as unknown as IntegrationSetupOrchestration;
  const source = {
    discoverNotion: async () => ({ items: [], hasMore: false }),
    discoverLinear: async () => ({ items: [], hasMore: false }),
    capturePostgres: async (sessionId: string, request: unknown) => {
      calls.push({ sessionId, request });
      return {
        item: { id: "source-1", title: "Native database capture" },
        revision: {
          id: "revision-1",
          contentHash: "a".repeat(64),
          capturedAt: AT,
        },
      };
    },
    captureNotion: async () => {
      throw new Error("not used");
    },
    captureLinear: async () => {
      throw new Error("not used");
    },
    capturePostHog: async () => {
      throw new Error("not used");
    },
    captureBetterStackLogs: async () => {
      throw new Error("not used");
    },
    captureLocalFile: async (sessionId: string, request: unknown) => {
      calls.push({ sessionId, request });
      return {
        item: { id: "source-file", title: "brief.md" },
        revision: { id: "revision-file", contentHash: "b".repeat(64), capturedAt: AT },
      };
    },
    captureLocalDirectory: async () => {
      throw new Error("not used");
    },
    requestProviderWriteGrant: (sessionId: string, request: unknown) => {
      calls.push({ sessionId, request });
      return {
        id: "write-request-1",
        state: "awaiting_user",
        requestedBySessionId: sessionId,
      };
    },
  } as never;
  const server = createIntegrationSetupMcpServer({
    orchestration: setup,
    agentSources: {
      orchestration: source,
      authorize: (operation) => {
        authorizations.push(operation);
        return { sessionId: "caller-session" };
      },
    },
  });
  const client = new Client({ name: "source-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  expect(tools).toContain("discover_notion_context");
  expect(tools).toContain("capture_postgresql_context");
  expect(tools).toContain("capture_better_stack_logs_context");
  expect(tools).toContain("capture_local_file_context");
  expect(tools).toContain("capture_local_directory_context");
  expect(tools).toContain("request_provider_write_access");
  const result = await client.callTool({
    name: "capture_postgresql_context",
    arguments: {
      integrationInstanceId: "postgres-native",
      capabilityProfileId: "read-query",
      title: "Native database capture",
      query: "SELECT 1",
      rowLimit: 10,
    },
  });
  expect(result.isError).not.toBe(true);
  expect(JSON.stringify(result)).toContain("revision-1");
  expect(authorizations).toEqual(["source.capture"]);
  expect(calls).toEqual([
    {
      sessionId: "caller-session",
      request: {
        integrationInstanceId: "postgres-native",
        capabilityProfileId: "read-query",
        title: "Native database capture",
        query: "SELECT 1",
        rowLimit: 10,
      },
    },
  ]);

  const localFile = await client.callTool({
    name: "capture_local_file_context",
    arguments: {
      integrationInstanceId: "project-files",
      capabilityProfileId: "capture",
      path: "/workspace/project/brief.md",
      mode: "managed_copy",
    },
  });
  expect(localFile.isError).not.toBe(true);
  expect(JSON.stringify(localFile)).toContain("revision-file");
  expect(authorizations).toEqual(["source.capture", "source.capture"]);
  expect(calls[1]).toEqual({
    sessionId: "caller-session",
    request: {
      integrationInstanceId: "project-files",
      capabilityProfileId: "capture",
      path: "/workspace/project/brief.md",
      mode: "managed_copy",
    },
  });

  const writeRequest = await client.callTool({
    name: "request_provider_write_access",
    arguments: {
      integrationInstanceId: "postgres-native",
      capabilityProfileId: "read-query",
      capability: "row.update",
      resourceScope: "table:public.review_queue",
      idempotencyKey: "review-queue-update",
      ttlSeconds: 600,
    },
  });
  expect(writeRequest.isError).not.toBe(true);
  expect(JSON.stringify(writeRequest)).toContain("write-request-1");
  expect(authorizations).toEqual(["source.capture", "source.capture", "source.request_write"]);
  expect(calls[2]).toEqual({
    sessionId: "caller-session",
    request: {
      integrationInstanceId: "postgres-native",
      capabilityProfileId: "read-query",
      capability: "row.update",
      resourceScope: "table:public.review_queue",
      idempotencyKey: "review-queue-update",
      ttlSeconds: 600,
    },
  });

  const rejected = await client.callTool({
    name: "capture_postgresql_context",
    arguments: {
      integrationInstanceId: "postgres-native",
      capabilityProfileId: "read-query",
      title: "Unsafe downgrade",
      query: "SELECT 1",
      sensitivity: "public",
      canvasId: "arbitrary-canvas",
    },
  });
  expect(rejected.isError).toBe(true);
  expect(authorizations).toHaveLength(3);

  const rejectedFile = await client.callTool({
    name: "capture_local_file_context",
    arguments: {
      integrationInstanceId: "project-files",
      capabilityProfileId: "capture",
      path: "/workspace/project/brief.md",
      canvasId: "arbitrary-canvas",
    },
  });
  expect(rejectedFile.isError).toBe(true);
  expect(authorizations).toHaveLength(3);

  await Promise.all([client.close(), server.close()]);
});

test("integration catalog advertises local read-only discovery and filters related records", async () => {
  const catalog = {
    hostId: "host",
    definitions: [{ id: "better-stack" }, { id: "other" }],
    instances: [
      { id: "logs", definitionId: "better-stack" },
      { id: "unrelated", definitionId: "other" },
    ],
    setupPlans: [
      { id: "plan", definitionId: "better-stack" },
      { id: "other-plan", definitionId: "other" },
    ],
  };
  const server = createIntegrationSetupMcpServer({
    orchestration: { snapshot: async () => catalog } as unknown as IntegrationSetupOrchestration,
  });
  const client = new Client({ name: "catalog-filter-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const metadata = (await client.listTools()).tools.find(
      (tool) => tool.name === "list_integration_catalog",
    );
    expect(metadata?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    const result = await client.callTool({
      name: "list_integration_catalog",
      arguments: { definitionId: "better-stack" },
    });
    const content = result.content as { type: string; text: string }[];
    expect(JSON.parse(content[0]!.text)).toEqual({
      hostId: "host",
      definitions: [{ id: "better-stack" }],
      instances: [{ id: "logs", definitionId: "better-stack" }],
      setupPlans: [{ id: "plan", definitionId: "better-stack" }],
    });
    const unknown = await client.callTool({
      name: "list_integration_catalog",
      arguments: { definitionId: "better_stack_logs" },
    });
    expect(unknown.isError).toBe(true);
    const error = (unknown.content as { text: string }[])[0]!.text;
    expect(error).toContain("Unknown integration definitionId: better_stack_logs");
    expect(error).toContain("Available definition IDs: better-stack, other");
    expect(error).toContain("does not establish missing access");
    expect(
      JSON.parse(
        (
          (await client.callTool({ name: "list_integration_catalog", arguments: {} })).content as {
            text: string;
          }[]
        )[0]!.text,
      ),
    ).toEqual(catalog);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
