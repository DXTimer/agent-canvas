import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  WORKFLOW_RUNTIME_PRIMITIVE_OPERATIONS,
  type WorkflowRuntimePrimitiveOperation,
} from "../workflow/primitive-agent-access";
import {
  WORKFLOW_PRIMITIVE_AUTHORING_OPERATIONS,
  type WorkflowPrimitiveAuthoringOperation,
} from "../workflow/primitive-authoring-access";
import {
  CONTEXT_WORK_OUTPUT_KINDS,
  workflowPrimitiveDiscovery,
  type AgentSessionOrchestrationOperation,
  type ContextWorkDependencyHealthRecord,
  type ContextWorkRunRecord,
  type ContinueContextWorkRunRequest,
  type IntegrationAuthorizationRequestRecord,
  type IntegrationAuthorizationRequestResponse,
  type IntegrationCatalogResponse,
  type IntegrationRouteVerificationResponse,
  type IntegrationSetupPlanRecord,
  type ManagedCliInstallationRequestRecord,
  type ManagedCliInstallationReview,
  type ProposeIntegrationSetupRequest,
  type StartContextWorkRunRequest,
  type CredentialBackendProfileRecord,
  type CredentialBackendSetupReview,
  type ProposeCredentialBackendProfileRequest,
  type CreateStandaloneWorkflowRequest,
  type MutateStandaloneWorkflowDraftRequest,
  type StandaloneWorkflowResponse,
  type StandaloneWorkflowsResponse,
  type UndoStandaloneWorkflowDraftRequest,
  type WorkflowActor,
  type ResolveWorkflowImprovementSourcesRequest,
  type SubmitWorkflowImprovementProposalRequest,
  type StartWorkflowEvaluationRequest,
} from "@agent-canvas/shared";
import {
  workflowDraftMutationSchema,
  workflowAuthoredExecutableDocumentSchema,
  workflowLayoutSchema,
} from "@agent-canvas/shared/schemas/workflow-authoring";
import {
  resolveWorkflowImprovementSourcesRequestSchema,
  startWorkflowEvaluationRequestSchema,
  submitWorkflowImprovementProposalRequestSchema,
} from "@agent-canvas/shared/schemas/workflow-improvement";
import type { AgentOutputCaptureRequest } from "../work/agent-output-capture";
import type { GenericWebhookTriggerService } from "../workflow/generic-webhook-trigger-v3";
import type { GenericWebhookTriggerV3Poller } from "../workflow/generic-webhook-trigger-v3-poller";
import type { WorkflowHeraldManagementService } from "../workflow/herald-management";
import {
  bindWorkflowHeraldSourceRequestSchema,
  bootstrapWorkflowHeraldSourceRequestSchema,
  setWorkflowHeraldSourceStatusRequestSchema,
  updateWorkflowHeraldSourceConfigRequestSchema,
} from "@agent-canvas/shared/schemas/workflow-herald-management";
import type {
  AgentBetterStackLogsCaptureRequest,
  AgentLinearCaptureRequest,
  AgentLinearDiscoveryRequest,
  AgentLocalDirectoryCaptureRequest,
  AgentLocalFileCaptureRequest,
  AgentNotionCaptureRequest,
  AgentNotionDiscoveryRequest,
  AgentPostgresCaptureRequest,
  AgentPostHogCaptureRequest,
  AgentProviderWriteGrantRequest,
  AgentSourceOrchestration,
  AgentSourceRefreshRequest,
} from "./agent-source-orchestration";

export type { AgentOutputCaptureRequest } from "../work/agent-output-capture";

export type IntegrationSetupOrchestration = {
  snapshot(hostId?: string): Promise<IntegrationCatalogResponse>;
  proposeSetup(request: ProposeIntegrationSetupRequest): Promise<IntegrationSetupPlanRecord>;
  requestAuthorization(
    setupPlanId: string,
    hostId?: string,
  ): Promise<IntegrationAuthorizationRequestResponse>;
  getAuthorizationRequest(
    requestId: string,
    hostId?: string,
  ): Promise<IntegrationAuthorizationRequestRecord | undefined>;
  verify(instanceId: string, hostId?: string): Promise<IntegrationRouteVerificationResponse>;
  requestManagedCliInstallation(
    setupPlanId: string,
    hostId?: string,
  ): Promise<ManagedCliInstallationRequestRecord>;
  getManagedCliInstallation(
    requestId: string,
    hostId?: string,
  ): Promise<ManagedCliInstallationReview | undefined>;
};

export type AgentWorkOrchestration = {
  listRuns(sessionId: string): ContextWorkRunRecord[];
  getRun(sessionId: string, runId: string): ContextWorkRunRecord;
  getDependencyHealth(sessionId: string, runId: string): ContextWorkDependencyHealthRecord;
  start(sessionId: string, request: StartContextWorkRunRequest): Promise<unknown>;
  continueRun(
    sessionId: string,
    runId: string,
    request: ContinueContextWorkRunRequest,
  ): Promise<unknown>;
  rerun(sessionId: string, runId: string, request: StartContextWorkRunRequest): Promise<unknown>;
  reproduce(sessionId: string, runId: string): Promise<unknown>;
  listOutputs(sessionId: string, runId: string): unknown[];
  captureOutput(
    sessionId: string,
    runId: string,
    request: AgentOutputCaptureRequest,
  ): Promise<unknown>;
};

export type CredentialBackendSetupOrchestration = {
  listProfiles(): CredentialBackendProfileRecord[];
  propose(request: ProposeCredentialBackendProfileRequest): CredentialBackendSetupReview;
  review(requestId: string): CredentialBackendSetupReview;
};

export type AgentWorkMcpAuthority = {
  orchestration: AgentWorkOrchestration;
  authorize(operation: AgentSessionOrchestrationOperation): { sessionId: string };
};

export type AgentSourceMcpAuthority = {
  orchestration: AgentSourceOrchestration;
  authorize(operation: Extract<AgentSessionOrchestrationOperation, `source.${string}`>): {
    sessionId: string;
  };
};

export type WorkflowAuthoringOrchestration = {
  runtimePrimitive?: (
    sessionId: string,
    operation: WorkflowRuntimePrimitiveOperation,
    request: Record<string, unknown>,
  ) => Promise<unknown>;
  authoringPrimitive?: (
    sessionId: string,
    operation: WorkflowPrimitiveAuthoringOperation,
    request: Record<string, unknown>,
  ) => Promise<unknown>;
  listStandaloneWorkflows(): StandaloneWorkflowsResponse;
  getStandaloneWorkflow(workflowId: string): StandaloneWorkflowResponse;
  createStandaloneWorkflow(input: CreateStandaloneWorkflowRequest, actor: WorkflowActor): unknown;
  mutateStandaloneWorkflowDraft(
    workflowId: string,
    input: MutateStandaloneWorkflowDraftRequest,
    actor: WorkflowActor,
  ): unknown;
  undoStandaloneWorkflowDraft(
    workflowId: string,
    input: UndoStandaloneWorkflowDraftRequest,
    actor: WorkflowActor,
  ): unknown;
};

export type WorkflowAuthoringMcpAuthority = {
  orchestration: WorkflowAuthoringOrchestration;
  authorize(operation: Extract<AgentSessionOrchestrationOperation, `workflow.${string}`>): {
    sessionId: string;
  };
};

export type GenericWebhookMcpAuthority = {
  service: GenericWebhookTriggerService;
  poller?: GenericWebhookTriggerV3Poller;
  heraldManagement?: WorkflowHeraldManagementService;
  authorize(operation: Extract<AgentSessionOrchestrationOperation, `generic_webhook.${string}`>): {
    sessionId: string;
  };
};

export type WorkflowImprovementOrchestration = {
  resolveSources(
    workflowId: string,
    request: ResolveWorkflowImprovementSourcesRequest,
    actor: WorkflowActor,
  ): unknown;
  submitProposal(
    workflowId: string,
    request: SubmitWorkflowImprovementProposalRequest,
    actor: WorkflowActor,
  ): unknown;
  startEvaluation?(
    workflowId: string,
    proposalId: string,
    request: StartWorkflowEvaluationRequest,
    actor: WorkflowActor,
  ): Promise<unknown> | unknown;
  getEvaluation?(
    workflowId: string,
    proposalId: string,
    evaluationId: string,
    actor: WorkflowActor,
  ): Promise<unknown> | unknown;
  reconcileEvaluation?(
    workflowId: string,
    proposalId: string,
    evaluationId: string,
    actor: WorkflowActor,
  ): Promise<unknown> | unknown;
};

export type WorkflowImprovementMcpAuthority = {
  orchestration: WorkflowImprovementOrchestration;
  authorize(operation: Extract<AgentSessionOrchestrationOperation, `workflow.${string}`>): {
    sessionId: string;
  };
};

import { registerAutomationTools, type AutomationMcpAuthority } from "../automations/mcp-tools";

export function createIntegrationSetupMcpServer({
  orchestration,
  agentWork,
  agentSources,
  workflowAuthoring,
  workflowImprovement,
  credentialBackends,
  genericWebhook,
  automations,
}: {
  orchestration: IntegrationSetupOrchestration;
  agentWork?: AgentWorkMcpAuthority;
  agentSources?: AgentSourceMcpAuthority;
  workflowAuthoring?: WorkflowAuthoringMcpAuthority;
  workflowImprovement?: WorkflowImprovementMcpAuthority;
  credentialBackends?: CredentialBackendSetupOrchestration;
  genericWebhook?: GenericWebhookMcpAuthority;
  automations?: AutomationMcpAuthority;
}) {
  const server = new McpServer({ name: "agent-canvas", version: "1.1.0" });
  if (automations) registerAutomationTools(server, automations);

  if (genericWebhook) {
    if (genericWebhook.heraldManagement) {
      const heraldManagement = genericWebhook.heraldManagement;
      server.registerTool(
        "herald_source_list",
        {
          title: "List Herald sources",
          description: "List local Herald sources with credential-free readiness and revisions.",
          inputSchema: z.object({}).strict(),
        },
        async () => {
          genericWebhook.authorize("generic_webhook.read");
          return text(heraldManagement.list());
        },
      );
      server.registerTool(
        "herald_source_get",
        {
          title: "Inspect Herald source",
          description: "Inspect one local Herald source without returning credential material.",
          inputSchema: z.object({ sourceId: boundedId() }).strict(),
        },
        async ({ sourceId }) => {
          genericWebhook.authorize("generic_webhook.read");
          return text(heraldManagement.read(sourceId));
        },
      );
      server.registerTool(
        "herald_source_bootstrap",
        {
          title: "Bootstrap Herald source",
          description:
            "Create or reconcile a host-bound disabled Herald source from an opaque credential reference.",
          inputSchema: z.object({ request: bootstrapWorkflowHeraldSourceRequestSchema }).strict(),
        },
        async ({ request }) => {
          genericWebhook.authorize("generic_webhook.write");
          return text(heraldManagement.bootstrap(request));
        },
      );
      server.registerTool(
        "herald_source_update_config",
        {
          title: "Update Herald source configuration",
          description: "Update a disabled Herald source using an expected source revision.",
          inputSchema: z
            .object({
              sourceId: boundedId(),
              request: updateWorkflowHeraldSourceConfigRequestSchema,
            })
            .strict(),
        },
        async ({ sourceId, request }) => {
          genericWebhook.authorize("generic_webhook.write");
          return text(heraldManagement.updateConfig(sourceId, request));
        },
      );
      server.registerTool(
        "herald_source_check",
        {
          title: "Check Herald source readiness",
          description: "Run a live Herald inspection and return credential-free readiness state.",
          inputSchema: z.object({ sourceId: boundedId() }).strict(),
        },
        async ({ sourceId }) => {
          genericWebhook.authorize("generic_webhook.read");
          return text(await heraldManagement.check(sourceId));
        },
      );
      server.registerTool(
        "herald_source_set_status",
        {
          title: "Activate or deactivate Herald source",
          description: "Change Herald reception state with an expected source revision.",
          inputSchema: z
            .object({ sourceId: boundedId(), request: setWorkflowHeraldSourceStatusRequestSchema })
            .strict(),
        },
        async ({ sourceId, request }) => {
          genericWebhook.authorize("generic_webhook.write");
          return text(heraldManagement.setStatus(sourceId, request));
        },
      );
      server.registerTool(
        "herald_source_bind",
        {
          title: "Bind Herald source to workflow",
          description: "Bind a Herald source to a typed active workflow trigger with a revision.",
          inputSchema: z
            .object({ sourceId: boundedId(), request: bindWorkflowHeraldSourceRequestSchema })
            .strict(),
        },
        async ({ sourceId, request }) => {
          genericWebhook.authorize("generic_webhook.write");
          return text(heraldManagement.bind(sourceId, request));
        },
      );
    }
    server.registerTool(
      "generic_webhook_status",
      {
        title: "Generic webhook status",
        description: "Read credential-free generic webhook runtime status and diagnostics.",
        inputSchema: z.object({}).strict(),
      },
      async () => {
        genericWebhook.authorize("generic_webhook.read");
        return text({
          ...genericWebhook.service.status(),
          poller: genericWebhook.poller?.status(),
        });
      },
    );
    server.registerTool(
      "generic_webhook_repair",
      {
        title: "Repair generic webhook drift",
        description:
          "Run the durable generic webhook recovery pass and return credential-free status.",
        inputSchema: z.object({}).strict(),
      },
      async () => {
        genericWebhook.authorize("generic_webhook.write");
        return text(
          await (genericWebhook.poller
            ? genericWebhook.poller.repair()
            : genericWebhook.service.repair()),
        );
      },
    );
    server.registerTool(
      "generic_webhook_diagnostics",
      {
        title: "Generic webhook diagnostics",
        description: "Read separate Canvas and Herald poller diagnostics without secret material.",
        inputSchema: z.object({}).strict(),
      },
      async () => {
        genericWebhook.authorize("generic_webhook.read");
        return text({
          ...genericWebhook.service.status(),
          diagnostics: true,
          poller: genericWebhook.poller?.status(),
        });
      },
    );
    server.registerTool(
      "generic_webhook_inspect",
      {
        title: "Inspect generic webhook release",
        description: "Inspect one persisted release, lifecycle, artifacts, and dispatch state.",
        inputSchema: z.object({ releaseId: boundedId() }).strict(),
      },
      async ({ releaseId }) => {
        genericWebhook.authorize("generic_webhook.read");
        const result = genericWebhook.service.inspect(releaseId);
        return text(result ?? { error: "Unknown generic webhook release." });
      },
    );
    server.registerTool(
      "generic_webhook_check",
      {
        title: "Check generic webhook artifacts",
        description: "Validate declarative generic webhook artifacts without persisting them.",
        inputSchema: z
          .object({
            manifest: z.record(z.string(), z.unknown()),
            output_contract: z.record(z.string(), z.unknown()),
            semantic_definition: z.record(z.string(), z.unknown()),
          })
          .strict(),
      },
      async (request) => {
        genericWebhook.authorize("generic_webhook.write");
        const checked = genericWebhook.service.check(
          request.manifest as never,
          undefined,
          request.output_contract as never,
          request.semantic_definition as never,
        );
        return text({
          object: "canvas_trigger_check",
          valid: true,
          diagnostics: [],
          prospective_digests: {
            manifest: checked.manifest_digest,
            output_contract: checked.output_contract_digest,
            semantic_definition: checked.semantic_definition_digest,
          },
        });
      },
    );
    server.registerTool(
      "generic_webhook_publish",
      {
        title: "Publish generic webhook release",
        description: "Persist an immutable declarative generic webhook release.",
        inputSchema: z.object({ request: z.record(z.string(), z.unknown()) }).strict(),
      },
      async ({ request }) => {
        genericWebhook.authorize("generic_webhook.write");
        return text(genericWebhook.service.publish(request as never));
      },
    );
    server.registerTool(
      "generic_webhook_preview",
      {
        title: "Preview generic webhook",
        description: "Evaluate a sample payload without persisting a release or claiming delivery.",
        inputSchema: z
          .object({
            manifest: z.record(z.string(), z.unknown()),
            sample_body: z.string().max(1_400_000),
            sample_headers: z.record(z.string(), z.unknown()),
          })
          .strict(),
      },
      async (request) => {
        genericWebhook.authorize("generic_webhook.test");
        const manifest = request.manifest as {
          transport: { policy_digest: string };
          checks: readonly unknown[];
        };
        const policy = genericWebhook.service.store.getPolicy(manifest.transport.policy_digest);
        if (!policy) throw new Error("The manifest policy artifact is not persisted.");
        const result = genericWebhook.service.preview({
          manifest: manifest as never,
          policy,
          body: decodeBase64Url(request.sample_body),
          headers: request.sample_headers as never,
        });
        const checked = genericWebhook.service.check(manifest as never, policy as never);
        const release = genericWebhook.service.store.getReleaseByManifestDigest(
          checked.manifest_digest,
        );
        if (!release) throw new Error("The manifest has no persisted release to preview.");
        return text({
          object: "canvas_trigger_preview",
          prospective_release_digest: release.release_digest,
          claims: result.claims,
          checks: manifest.checks,
          persisted: false,
        });
      },
    );
    server.registerTool(
      "generic_webhook_lifecycle",
      {
        title: "Update generic webhook lifecycle",
        description: "Apply a signed publish, retire, or quarantine lifecycle artifact.",
        inputSchema: z.object({ lifecycle: z.record(z.string(), z.unknown()) }).strict(),
      },
      async ({ lifecycle }) => {
        genericWebhook.authorize("generic_webhook.write");
        return text(genericWebhook.service.publishLifecycle(lifecycle as never));
      },
    );
    server.registerTool(
      "generic_webhook_advance_lifecycle",
      {
        title: "Advance generic webhook lifecycle",
        description:
          "Advance a published release to the final Herald authorization revision; the daemon signs the lifecycle with its host-bound authority.",
        inputSchema: z
          .object({
            release_id: z.string().min(1),
            authorization_revision: z.number().int().positive(),
          })
          .strict(),
      },
      async (request) => {
        genericWebhook.authorize("generic_webhook.write");
        return text(genericWebhook.service.advancePublishedLifecycle(request));
      },
    );
    server.registerTool(
      "generic_webhook_manual_test",
      {
        title: "Run generic webhook manual test",
        description:
          "Evaluate a manual test without provider acceptance or external delivery claims.",
        inputSchema: z.object({ request: z.record(z.string(), z.unknown()) }).strict(),
      },
      async ({ request }) => {
        genericWebhook.authorize("generic_webhook.test");
        return text(genericWebhook.service.test(request as never));
      },
    );
  }

  server.registerTool(
    "list_integration_catalog",
    {
      title: "List integration catalog",
      description:
        "Inspect credential-free integration definitions, instances, and setup plans. Reuse returned discovery evidence. Filter by a definitionId returned by this catalog, not a tool name. Unknown IDs are rejected; a known definition with no instances means it has not been configured on this host.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z
        .object({ hostId: optionalHostId(), definitionId: boundedId().optional() })
        .strict(),
    },
    async ({ hostId, definitionId }) => {
      const snapshot = await orchestration.snapshot(hostId);
      if (
        definitionId &&
        !snapshot.definitions.some((definition) => definition.id === definitionId)
      )
        throw new Error(
          `Unknown integration definitionId: ${definitionId}. Available definition IDs: ${snapshot.definitions.map((definition) => definition.id).join(", ") || "none"}. Use an ID returned by this catalog; an unknown filter does not establish missing access.`,
        );
      return text(
        definitionId
          ? {
              ...snapshot,
              definitions: snapshot.definitions.filter((d) => d.id === definitionId),
              instances: snapshot.instances.filter((i) => i.definitionId === definitionId),
              setupPlans: snapshot.setupPlans.filter((p) => p.definitionId === definitionId),
            }
          : snapshot,
      );
    },
  );

  server.registerTool(
    "propose_integration_setup",
    {
      title: "Propose integration setup",
      description:
        "Create a credential-free setup plan. This never submits a secret or grants authority.",
      inputSchema: z
        .object({
          objective: z.string().trim().min(1).max(4_000),
          definitionId: boundedId(),
          instanceLabel: z.string().trim().min(1).max(160),
          hostId: optionalHostId(),
          routeId: boundedId().optional(),
          routeKind: z.enum(["native", "mcp", "managed_cli"]).optional(),
          runtimeAdapters: z
            .array(z.enum(["claude", "codex"]))
            .max(2)
            .optional(),
          activationScope: z.enum(["global", "project"]).optional(),
          projectPath: z.string().trim().min(1).max(4_096).optional(),
          capabilityProfileIds: z.array(boundedId()).min(1).max(32),
          config: z.record(z.string(), z.unknown()),
        })
        .strict(),
    },
    async (request) => {
      const plan = await orchestration.proposeSetup({
        ...request,
        requestSurface: "agent_mcp_api",
      });
      return text({
        plan,
        nextAction:
          plan.blockers.includes("software_missing") && plan.managedCliInstallation
            ? "Call request_managed_cli_installation. A human must approve the exact install and rollback plan in Agent Canvas."
            : plan.blockers.includes("route_not_implemented") ||
                plan.blockers.includes("software_missing")
              ? "Resolve the plan blockers before requesting authorization."
              : "Call request_integration_authorization. A human must complete authorization in Agent Canvas.",
      });
    },
  );

  server.registerTool(
    "request_managed_cli_installation",
    {
      title: "Request managed CLI installation",
      description:
        "Ask Agent Canvas to present the exact digest-bound install and rollback plan to a human. This tool cannot approve or execute it.",
      inputSchema: z.object({ setupPlanId: boundedId(), hostId: optionalHostId() }).strict(),
    },
    async ({ setupPlanId, hostId }) =>
      text({
        installation: await orchestration.requestManagedCliInstallation(setupPlanId, hostId),
        nextAction: "Wait for a human to approve or deny software installation in Agent Canvas.",
      }),
  );

  server.registerTool(
    "get_managed_cli_installation",
    {
      title: "Get managed CLI installation",
      description:
        "Check a managed CLI installation request and its credential-free reviewed plan.",
      inputSchema: z.object({ requestId: boundedId(), hostId: optionalHostId() }).strict(),
    },
    async ({ requestId, hostId }) => {
      const installation = await orchestration.getManagedCliInstallation(requestId, hostId);
      if (!installation) throw new Error("Unknown managed CLI installation request.");
      return text(installation);
    },
  );

  server.registerTool(
    "request_integration_authorization",
    {
      title: "Request integration authorization",
      description:
        "Ask Agent Canvas to present an authorization request to a human. This tool cannot fulfill the request.",
      inputSchema: z.object({ setupPlanId: boundedId(), hostId: optionalHostId() }).strict(),
    },
    async ({ setupPlanId, hostId }) =>
      text({
        authorization: await orchestration.requestAuthorization(setupPlanId, hostId),
        nextAction: "Wait for a human to authorize or reject this request in Agent Canvas.",
      }),
  );

  server.registerTool(
    "get_integration_authorization",
    {
      title: "Get integration authorization",
      description: "Check a previously requested human authorization without reading credentials.",
      inputSchema: z.object({ requestId: boundedId(), hostId: optionalHostId() }).strict(),
    },
    async ({ requestId, hostId }) => {
      const request = await orchestration.getAuthorizationRequest(requestId, hostId);
      if (!request) throw new Error("Unknown integration authorization request.");
      return text(request);
    },
  );

  server.registerTool(
    "verify_integration_route",
    {
      title: "Verify integration route",
      description:
        "Verify that an authorized route works on its credential host. The result never contains credentials.",
      inputSchema: z.object({ instanceId: boundedId(), hostId: optionalHostId() }).strict(),
    },
    async ({ instanceId, hostId }) => text(await orchestration.verify(instanceId, hostId)),
  );

  if (credentialBackends) {
    server.registerTool(
      "list_credential_backends",
      {
        title: "List credential backends",
        description:
          "Inspect credential-free backend profiles and their status. Bootstrap credentials are never returned.",
        inputSchema: z.object({}).strict(),
      },
      async () =>
        text({
          profiles: credentialBackends.listProfiles().map((profile) => ({
            id: profile.id,
            kind: profile.kind,
            hostId: profile.hostId,
            state: profile.state,
            bootstrap: profile.bootstrap,
            createdAt: profile.createdAt,
            updatedAt: profile.updatedAt,
            ...(profile.verifiedAt ? { verifiedAt: profile.verifiedAt } : {}),
            ...(profile.revokedAt ? { revokedAt: profile.revokedAt } : {}),
            ...(profile.failureReason ? { failureReason: profile.failureReason } : {}),
          })),
        }),
    );

    server.registerTool(
      "propose_credential_backend",
      {
        title: "Propose credential backend",
        description:
          "Propose an Infisical credential store using structured non-secret fields. A human must enter the machine identity and approve the exact scope in Agent Canvas.",
        inputSchema: z
          .object({
            profileId: boundedId(),
            hostId: boundedId(),
            apiUrl: z.string().url().max(2_048),
            projectId: z.string().trim().min(1).max(512),
            environment: z.string().trim().min(1).max(256),
            secretPath: z.string().trim().min(1).max(2_048),
          })
          .strict(),
      },
      async (request) =>
        text({
          setup: credentialBackends.propose({
            ...request,
            kind: "infisical",
            requestSurface: "agent_mcp",
          }),
          nextAction:
            "A human must enter the Infisical machine-identity credentials and approve the exact backend scope in Agent Canvas.",
        }),
    );

    server.registerTool(
      "get_credential_backend_setup",
      {
        title: "Get credential backend setup",
        description:
          "Check a credential-backend setup request without reading its bootstrap credentials.",
        inputSchema: z.object({ requestId: boundedId() }).strict(),
      },
      async ({ requestId }) => text(credentialBackends.review(requestId)),
    );
  }

  if (agentWork) registerAgentWorkTools(server, agentWork);
  if (agentSources) registerAgentSourceTools(server, agentSources);
  if (workflowAuthoring) registerWorkflowAuthoringTools(server, workflowAuthoring);
  if (workflowImprovement) registerWorkflowImprovementTools(server, workflowImprovement);

  return server;
}

function registerWorkflowImprovementTools(
  server: McpServer,
  authority: WorkflowImprovementMcpAuthority,
) {
  server.registerTool(
    "resolve_workflow_improvement_sources",
    {
      title: "Resolve workflow improvement sources",
      description:
        "Resolve selected prior sessions or generic workflow runs into bounded, sanitized, immutable context. Access remains limited to this authoring session's granted context.",
      inputSchema: z
        .object({
          workflowId: boundedId(),
          request: resolveWorkflowImprovementSourcesRequestSchema,
        })
        .strict(),
    },
    async ({ workflowId, request }) => {
      const actor = authority.authorize("workflow.read");
      return text(
        authority.orchestration.resolveSources(workflowId, request, {
          kind: "agent",
          id: actor.sessionId,
        }),
      );
    },
  );
  server.registerTool(
    "submit_workflow_improvement_proposal",
    {
      title: "Submit workflow improvement proposal",
      description:
        "Submit reviewable canonical mutations, rationale, and revisioned evaluation cases against an exact workflow base. This never applies or activates the proposal.",
      inputSchema: z
        .object({
          workflowId: boundedId(),
          request: submitWorkflowImprovementProposalRequestSchema,
        })
        .strict(),
    },
    async ({ workflowId, request }) => {
      const actor = authority.authorize("workflow.mutate");
      return text(
        authority.orchestration.submitProposal(workflowId, request, {
          kind: "agent",
          id: actor.sessionId,
        }),
      );
    },
  );
  if (
    authority.orchestration.startEvaluation &&
    authority.orchestration.getEvaluation &&
    authority.orchestration.reconcileEvaluation
  ) {
    const startEvaluation = authority.orchestration.startEvaluation;
    const getEvaluation = authority.orchestration.getEvaluation;
    const reconcileEvaluation = authority.orchestration.reconcileEvaluation;
    server.registerTool(
      "start_workflow_improvement_evaluation",
      {
        title: "Start workflow improvement evaluation",
        description:
          "Start a durable evaluation of an exact proposed executable. This does not apply or activate the proposal and never synthesizes human decisions.",
        inputSchema: z
          .object({
            workflowId: boundedId(),
            proposalId: boundedId(),
            request: startWorkflowEvaluationRequestSchema,
          })
          .strict(),
      },
      async ({ workflowId, proposalId, request }) => {
        const actor = authority.authorize("workflow.mutate");
        return text(
          await startEvaluation(workflowId, proposalId, request, {
            kind: "agent",
            id: actor.sessionId,
          }),
        );
      },
    );
    server.registerTool(
      "get_workflow_improvement_evaluation",
      {
        title: "Get workflow improvement evaluation",
        description:
          "Read a durable evaluation job, its limitations, and any canonical evaluator result.",
        inputSchema: z
          .object({
            workflowId: boundedId(),
            proposalId: boundedId(),
            evaluationId: boundedId(),
          })
          .strict(),
      },
      async ({ workflowId, proposalId, evaluationId }) => {
        const actor = authority.authorize("workflow.read");
        return text(
          await getEvaluation(workflowId, proposalId, evaluationId, {
            kind: "agent",
            id: actor.sessionId,
          }),
        );
      },
    );
    server.registerTool(
      "reconcile_workflow_improvement_evaluation",
      {
        title: "Reconcile workflow improvement evaluation",
        description:
          "Refresh a running evaluation from durable generic-run state. Human-wait jobs remain paused until a human responds through the normal workflow control path.",
        inputSchema: z
          .object({
            workflowId: boundedId(),
            proposalId: boundedId(),
            evaluationId: boundedId(),
          })
          .strict(),
      },
      async ({ workflowId, proposalId, evaluationId }) => {
        const actor = authority.authorize("workflow.mutate");
        return text(
          await reconcileEvaluation(workflowId, proposalId, evaluationId, {
            kind: "agent",
            id: actor.sessionId,
          }),
        );
      },
    );
  }
}

function registerWorkflowAuthoringTools(
  server: McpServer,
  authority: WorkflowAuthoringMcpAuthority,
) {
  if (authority.orchestration.runtimePrimitive)
    server.registerTool(
      "workflow_runtime_primitive",
      {
        title: "Use workflow state and events",
        description:
          "Read or commit state, emit typed events, or publish an immutable generated script within this session's active workflow attempt. Start with context. All operations recheck the live handler and attempt fence; event acknowledgements belong to the coordinator.",
        inputSchema: z
          .object({
            operation: z.enum(WORKFLOW_RUNTIME_PRIMITIVE_OPERATIONS),
            request: z.record(z.string(), z.unknown()).default({}),
          })
          .strict(),
      },
      async ({ operation, request }) => {
        const actor = authority.authorize(
          [
            "context",
            "state.read",
            "state.list",
            "state.history",
            "artifact.read",
            "artifact.list",
          ].includes(operation)
            ? "workflow.read"
            : "workflow.mutate",
        );
        return text(
          await authority.orchestration.runtimePrimitive!(actor.sessionId, operation, request),
        );
      },
    );
  server.registerTool(
    "discover_workflow_primitives",
    {
      title: "Discover workflow primitives",
      description:
        "Inspect available workflow contracts, execution profiles, state semantics, and the schema-v5 activation gate before authoring a workflow.",
      inputSchema: z.object({}).strict(),
    },
    async () => {
      const actor = authority.authorize("workflow.read");
      return text(
        authority.orchestration.authoringPrimitive
          ? await authority.orchestration.authoringPrimitive(actor.sessionId, "discover", {})
          : workflowPrimitiveDiscovery(),
      );
    },
  );
  if (authority.orchestration.authoringPrimitive)
    server.registerTool(
      "prepare_workflow_primitive",
      {
        title: "Prepare workflow scripts and environments",
        description:
          "Publish immutable scripts or declare and prepare a dependency environment for use in workflow proposals. Returned identities remain scoped to this authoring session. No workflow is activated.",
        inputSchema: z
          .object({
            operation: z.enum(WORKFLOW_PRIMITIVE_AUTHORING_OPERATIONS),
            request: z.record(z.string(), z.unknown()).default({}),
          })
          .strict(),
      },
      async ({ operation, request }) => {
        const actor = authority.authorize(
          operation === "discover" ? "workflow.read" : "workflow.mutate",
        );
        return text(
          await authority.orchestration.authoringPrimitive!(actor.sessionId, operation, request),
        );
      },
    );
  server.registerTool(
    "list_standalone_workflows",
    {
      title: "List standalone workflows",
      description: "List durable standalone workflow identities visible on this Agent Canvas host.",
      inputSchema: z.object({}).strict(),
    },
    async () => {
      authority.authorize("workflow.read");
      return text(authority.orchestration.listStandaloneWorkflows());
    },
  );
  server.registerTool(
    "get_standalone_workflow",
    {
      title: "Get standalone workflow draft",
      description:
        "Read one workflow's authoritative executable revision, layout revision, immutable versions, and active selection before proposing edits.",
      inputSchema: z.object({ workflowId: boundedId() }).strict(),
    },
    async ({ workflowId }) => {
      authority.authorize("workflow.read");
      return text(authority.orchestration.getStandaloneWorkflow(workflowId));
    },
  );
  server.registerTool(
    "create_standalone_workflow",
    {
      title: "Create standalone workflow draft",
      description:
        "Create a standalone workflow draft. The authenticated session is recorded as creator; actor fields are never accepted.",
      inputSchema: z
        .object({
          workflowId: boundedId(),
          executable: workflowAuthoredExecutableDocumentSchema,
          layout: workflowLayoutSchema.optional(),
        })
        .strict(),
    },
    async (request) => {
      const actor = authority.authorize("workflow.create");
      return text(
        authority.orchestration.createStandaloneWorkflow(request, {
          kind: "agent",
          id: actor.sessionId,
        }),
      );
    },
  );
  server.registerTool(
    "mutate_standalone_workflow",
    {
      title: "Mutate standalone workflow draft",
      description:
        "Apply one atomic, idempotent batch against exact executable and layout revisions. On conflict, read the draft again and discuss the merge; never silently overwrite it.",
      inputSchema: z
        .object({
          workflowId: boundedId(),
          expectedRevision: z.number().int().nonnegative(),
          expectedLayoutRevision: z.number().int().nonnegative(),
          clientMutationId: boundedId(),
          mutations: z.array(workflowDraftMutationSchema).min(1).max(100),
        })
        .strict(),
    },
    async ({ workflowId, ...request }) => {
      const actor = authority.authorize("workflow.mutate");
      return text(
        authority.orchestration.mutateStandaloneWorkflowDraft(workflowId, request, {
          kind: "agent",
          id: actor.sessionId,
        }),
      );
    },
  );
  server.registerTool(
    "undo_standalone_workflow_mutation",
    {
      title: "Undo latest standalone workflow mutation",
      description:
        "Append an audited undo of the latest mutation using exact executable and layout revisions.",
      inputSchema: z
        .object({
          workflowId: boundedId(),
          expectedRevision: z.number().int().nonnegative(),
          expectedLayoutRevision: z.number().int().nonnegative(),
          clientMutationId: boundedId(),
        })
        .strict(),
    },
    async ({ workflowId, ...request }) => {
      const actor = authority.authorize("workflow.mutate");
      return text(
        authority.orchestration.undoStandaloneWorkflowDraft(workflowId, request, {
          kind: "agent",
          id: actor.sessionId,
        }),
      );
    },
  );
}

function registerAgentSourceTools(server: McpServer, authority: AgentSourceMcpAuthority) {
  const base = {
    integrationInstanceId: boundedId(),
    capabilityProfileId: boundedId(),
  };
  server.registerTool(
    "capture_local_file_context",
    {
      title: "Capture local file context",
      description:
        "Capture one file under an exact, human-approved host-local root through this session's live-context grant.",
      inputSchema: z
        .object({
          ...base,
          path: z.string().trim().min(1).max(4_096),
          mode: z.enum(["managed_copy", "reference_only"]).optional(),
          trustLevel: z.enum(["user", "trusted_source", "untrusted_external"]).optional(),
          sensitivity: confidentialSensitivity(),
        })
        .strict(),
    },
    async (request: AgentLocalFileCaptureRequest) => {
      const actor = authority.authorize("source.capture");
      return text(
        sourceCaptureResult(
          await authority.orchestration.captureLocalFile(actor.sessionId, request),
        ),
      );
    },
  );
  server.registerTool(
    "capture_local_directory_context",
    {
      title: "Capture local directory context",
      description:
        "Capture a bounded directory under an exact, human-approved host-local root through this session's live-context grant.",
      inputSchema: z
        .object({
          ...base,
          path: z.string().trim().min(1).max(4_096),
          mode: z.enum(["managed_copy", "reference_only"]).optional(),
          ignore: z.array(z.string().trim().min(1).max(512)).max(100).optional(),
          fileCountLimit: z.number().int().min(1).max(10_000).optional(),
          byteLimit: z
            .number()
            .int()
            .min(1)
            .max(512 * 1024 * 1024)
            .optional(),
          trustLevel: z.enum(["user", "trusted_source", "untrusted_external"]).optional(),
          sensitivity: confidentialSensitivity(),
        })
        .strict(),
    },
    async (request: AgentLocalDirectoryCaptureRequest) => {
      const actor = authority.authorize("source.capture");
      return text(
        sourceCaptureResult(
          await authority.orchestration.captureLocalDirectory(actor.sessionId, request),
        ),
      );
    },
  );
  server.registerTool(
    "discover_notion_context",
    {
      title: "Discover Notion context",
      description:
        "Search an explicitly granted native Notion integration without receiving its credential.",
      inputSchema: z
        .object({
          ...base,
          query: z.string().trim().max(2_000).optional(),
          cursor: z.string().trim().max(4_000).optional(),
          pageSize: z.number().int().min(1).max(100).optional(),
        })
        .strict(),
    },
    async (request: AgentNotionDiscoveryRequest) => {
      const actor = authority.authorize("source.discover");
      return text(await authority.orchestration.discoverNotion(actor.sessionId, request));
    },
  );
  server.registerTool(
    "discover_linear_context",
    {
      title: "Discover Linear context",
      description:
        "Search an explicitly granted native Linear integration without receiving its credential.",
      inputSchema: z
        .object({
          ...base,
          query: z.string().trim().max(2_000).optional(),
          teamId: boundedOptionalText(256),
          updatedAfter: boundedOptionalText(64),
          cursor: z.string().trim().max(4_000).optional(),
          pageSize: z.number().int().min(1).max(100).optional(),
        })
        .strict(),
    },
    async (request: AgentLinearDiscoveryRequest) => {
      const actor = authority.authorize("source.discover");
      return text(await authority.orchestration.discoverLinear(actor.sessionId, request));
    },
  );
  server.registerTool(
    "capture_postgresql_context",
    {
      title: "Capture PostgreSQL context",
      description:
        "Run a bounded read-only query through an explicitly granted native or managed-psql route and persist an immutable source revision.",
      inputSchema: z
        .object({
          ...base,
          title: z.string().trim().min(1).max(200),
          query: z.string().trim().min(1).max(100_000),
          rowLimit: z.number().int().min(1).max(10_000).optional(),
          byteLimit: z
            .number()
            .int()
            .min(1_024)
            .max(64 * 1024 * 1024)
            .optional(),
          timeoutMs: z.number().int().min(100).max(120_000).optional(),
          sensitivity: confidentialSensitivity(),
        })
        .strict(),
    },
    async (request: AgentPostgresCaptureRequest) => {
      const actor = authority.authorize("source.capture");
      return text(
        sourceCaptureResult(
          await authority.orchestration.capturePostgres(actor.sessionId, request),
        ),
      );
    },
  );
  server.registerTool(
    "capture_notion_context",
    {
      title: "Capture Notion context",
      description:
        "Capture a page through an explicitly granted native Notion route as an immutable source revision.",
      inputSchema: z
        .object({
          ...base,
          pageId: z.string().trim().min(1).max(512),
          title: z.string().trim().min(1).max(200).optional(),
          includeTranscript: z.boolean().optional(),
          includeAttachments: z.boolean().optional(),
          maxBytes: z
            .number()
            .int()
            .min(1_024)
            .max(64 * 1024 * 1024)
            .optional(),
          sensitivity: confidentialSensitivity(),
        })
        .strict(),
    },
    async (request: AgentNotionCaptureRequest) => {
      const actor = authority.authorize("source.capture");
      return text(
        sourceCaptureResult(await authority.orchestration.captureNotion(actor.sessionId, request)),
      );
    },
  );
  server.registerTool(
    "capture_linear_context",
    {
      title: "Capture Linear context",
      description:
        "Capture an issue through an explicitly granted native Linear route as an immutable source revision.",
      inputSchema: z
        .object({
          ...base,
          issueId: z.string().trim().min(1).max(512),
          title: z.string().trim().min(1).max(200).optional(),
          sensitivity: confidentialSensitivity(),
        })
        .strict(),
    },
    async (request: AgentLinearCaptureRequest) => {
      const actor = authority.authorize("source.capture");
      return text(
        sourceCaptureResult(await authority.orchestration.captureLinear(actor.sessionId, request)),
      );
    },
  );
  server.registerTool(
    "capture_posthog_context",
    {
      title: "Capture PostHog context",
      description:
        "Run a bounded read-only query through an explicitly granted native PostHog route and persist an immutable source revision.",
      inputSchema: postHogCaptureSchema(base),
    },
    async (request: AgentPostHogCaptureRequest) => {
      const actor = authority.authorize("source.capture");
      return text(
        sourceCaptureResult(await authority.orchestration.capturePostHog(actor.sessionId, request)),
      );
    },
  );
  server.registerTool(
    "capture_better_stack_logs_context",
    {
      title: "Capture Better Stack Logs context",
      description:
        "Run a bounded read-only query with an explicit time range through a task-scoped Better Stack Logs route and persist an immutable revision.",
      inputSchema: betterStackLogsCaptureSchema(base),
    },
    async (request: AgentBetterStackLogsCaptureRequest) => {
      const actor = authority.authorize("source.capture");
      return text(
        sourceCaptureResult(
          await authority.orchestration.captureBetterStackLogs(actor.sessionId, request),
        ),
      );
    },
  );
  server.registerTool(
    "refresh_context_source",
    {
      title: "Refresh captured context",
      description:
        "Create a fresh immutable revision of an existing source through this session's exact live-context grant.",
      inputSchema: z
        .object({
          sourceItemId: boundedId(),
          capabilityProfileId: boundedId(),
          title: z.string().trim().min(1).max(200).optional(),
          query: z.string().trim().min(1).max(100_000).optional(),
          mode: z.enum(["managed_copy", "reference_only"]).optional(),
          ignore: z.array(z.string().trim().min(1).max(512)).max(100).optional(),
          fileCountLimit: z.number().int().min(1).max(10_000).optional(),
          rowLimit: z.number().int().min(1).max(10_000).optional(),
          byteLimit: z
            .number()
            .int()
            .min(1)
            .max(512 * 1024 * 1024)
            .optional(),
          timeoutMs: z.number().int().min(100).max(120_000).optional(),
          insightId: boundedOptionalText(512),
          timeRange: z
            .object({
              from: z.string().trim().min(1).max(128),
              to: z.string().trim().min(1).max(128),
            })
            .strict()
            .optional(),
          filters: z.record(z.string(), z.unknown()).optional(),
          breakdowns: z.array(z.string().trim().min(1).max(512)).max(100).optional(),
          timezone: boundedOptionalText(128),
          sampling: z.number().min(0).max(1).optional(),
          sourceId: boundedOptionalText(512),
          copyMode: z.enum(["managed_copy", "source_only"]).optional(),
          includeTranscript: z.boolean().optional(),
          includeAttachments: z.boolean().optional(),
          maxBytes: z
            .number()
            .int()
            .min(1)
            .max(512 * 1024 * 1024)
            .optional(),
          sensitivity: confidentialSensitivity(),
        })
        .strict(),
    },
    async (request: AgentSourceRefreshRequest) => {
      const actor = authority.authorize("source.capture");
      return text(
        sourceCaptureResult(await authority.orchestration.refreshSource(actor.sessionId, request)),
      );
    },
  );
  server.registerTool(
    "request_provider_write_access",
    {
      title: "Request provider write access",
      description:
        "Create a temporary exact-scope human-approval request bound to this session's active live-context grant and setup plan. This tool cannot approve or use write authority.",
      inputSchema: z
        .object({
          ...base,
          capability: z.string().trim().min(1).max(200),
          resourceScope: z.string().trim().min(1).max(200),
          idempotencyKey: z.string().trim().min(1).max(128),
          ttlSeconds: z.number().int().min(60).max(86_400).optional(),
        })
        .strict(),
    },
    async (request: AgentProviderWriteGrantRequest) => {
      const actor = authority.authorize("source.request_write");
      return text({
        request: authority.orchestration.requestProviderWriteGrant(actor.sessionId, request),
        nextAction:
          "Wait for a human to review the exact capability, resource, setup plan, and expiry in Sources and approve it with Touch ID.",
      });
    },
  );
}

function registerAgentWorkTools(server: McpServer, authority: AgentWorkMcpAuthority) {
  const { orchestration } = authority;
  server.registerTool(
    "list_context_work_runs",
    {
      title: "List accessible context-work runs",
      description: "List only work created by or containing this authenticated agent session.",
      inputSchema: z.object({}).strict(),
    },
    async () => {
      const actor = authority.authorize("work.read");
      return text(orchestration.listRuns(actor.sessionId));
    },
  );
  server.registerTool(
    "get_context_work",
    {
      title: "Get context work",
      description: "Inspect one accessible work run and its current dependency health.",
      inputSchema: z.object({ runId: boundedId() }).strict(),
    },
    async ({ runId }) => {
      const actor = authority.authorize("work.read");
      return text({
        run: orchestration.getRun(actor.sessionId, runId),
        dependencyHealth: orchestration.getDependencyHealth(actor.sessionId, runId),
      });
    },
  );
  server.registerTool(
    "start_context_work",
    {
      title: "Start context-enabled work",
      description:
        "Start bounded child work using explicit inherited pinned/live/hybrid context. Credentials are never accepted.",
      inputSchema: startWorkSchema(),
    },
    async (request) => {
      const actor = authority.authorize("work.start");
      return text(await orchestration.start(actor.sessionId, request));
    },
  );
  server.registerTool(
    "continue_context_work",
    {
      title: "Continue context-enabled work",
      description:
        "Continue child work created by this agent session, optionally updating its context.",
      inputSchema: z
        .object({
          runId: boundedId(),
          text: z.string().trim().min(1).max(100_000),
          contextMode: z.enum(["pinned", "live", "hybrid"]).optional(),
          contextPackageId: boundedId().optional(),
          contextSelection: contextSelectionSchema().optional(),
          liveCapabilities: liveCapabilitiesSchema().optional(),
        })
        .strict(),
    },
    async ({ runId, ...request }) => {
      const actor = authority.authorize("work.continue");
      return text(await orchestration.continueRun(actor.sessionId, runId, request));
    },
  );
  server.registerTool(
    "rerun_context_work",
    {
      title: "Rerun context-enabled work",
      description:
        "Rerun child work created by this agent session with current context selection or explicit credential-free overrides.",
      inputSchema: z
        .object({ runId: boundedId(), overrides: startWorkSchema().optional() })
        .strict(),
    },
    async ({ runId, overrides }) => {
      const actor = authority.authorize("work.rerun");
      return text(await orchestration.rerun(actor.sessionId, runId, overrides ?? {}));
    },
  );
  server.registerTool(
    "reproduce_context_work",
    {
      title: "Reproduce context-enabled work",
      description:
        "Attempt exact reproduction of child work created by this agent session; fails closed when package, route, authorization, or runtime provenance drifted.",
      inputSchema: z.object({ runId: boundedId() }).strict(),
    },
    async ({ runId }) => {
      const actor = authority.authorize("work.reproduce");
      return text(await orchestration.reproduce(actor.sessionId, runId));
    },
  );
  server.registerTool(
    "list_context_work_outputs",
    {
      title: "List context-work outputs",
      description: "List durable outputs recorded for one accessible context-work run.",
      inputSchema: z.object({ runId: boundedId() }).strict(),
    },
    async ({ runId }) => {
      const actor = authority.authorize("work.read");
      return text(orchestration.listOutputs(actor.sessionId, runId));
    },
  );
  server.registerTool(
    "capture_context_work_output",
    {
      title: "Capture a context-work output",
      description:
        "Store a bounded generated report, decision, visualization payload, dataset, plan, code change, or file artifact with run provenance. Optionally promote it to reusable canvas context. Never include credentials.",
      inputSchema: z
        .object({
          runId: boundedId(),
          sessionId: boundedId().optional(),
          kind: z.enum(CONTEXT_WORK_OUTPUT_KINDS),
          title: z.string().trim().min(1).max(256),
          content: z.string().min(1).max(1_048_576),
          mediaType: z
            .enum(["text/plain", "text/markdown", "application/json"])
            .default("text/markdown"),
          metadata: z.record(z.string(), z.unknown()).default({}),
          promote: z
            .object({
              canvasId: boundedId().optional(),
              position: z
                .object({ x: z.number().finite(), y: z.number().finite() })
                .strict()
                .optional(),
              sensitivity: z.enum(["public", "internal", "confidential", "restricted"]).optional(),
            })
            .strict()
            .optional(),
        })
        .strict(),
    },
    async ({ runId, ...request }) => {
      const actor = authority.authorize("work.output");
      return text(await orchestration.captureOutput(actor.sessionId, runId, request));
    },
  );
}

function startWorkSchema() {
  return z
    .object({
      objective: z.string().trim().min(1).max(4_000).optional(),
      prompt: z.string().trim().min(1).max(100_000).optional(),
      runtimeAdapter: z.enum(["claude-code", "codex-cli"]).optional(),
      providerInstanceId: boundedId().optional(),
      contextMode: z.enum(["pinned", "live", "hybrid"]).optional(),
      contextPackageId: boundedId().optional(),
      contextSelection: contextSelectionSchema().optional(),
      liveCapabilities: liveCapabilitiesSchema().optional(),
    })
    .strict();
}

function contextSelectionSchema() {
  return z
    .object({
      selectedObjectIds: z.array(boundedId()).max(256),
      canvasId: boundedId().optional(),
      scopeKind: z
        .enum([
          "selected_object",
          "direct_neighbors",
          "selected_subgraph",
          "provenance_chain",
          "branch",
          "workspace",
          "whole_canvas",
        ])
        .optional(),
      explicitExtraObjectIds: z.array(boundedId()).max(256).optional(),
      tokenBudget: z.number().int().positive().max(10_000_000).optional(),
    })
    .strict();
}

function liveCapabilitiesSchema() {
  return z
    .array(
      z
        .object({
          integrationInstanceId: boundedId(),
          capabilityProfileIds: z.array(boundedId()).min(1).max(32),
          setupPlanId: boundedId().optional(),
          operations: z
            .array(z.enum(["discover", "read", "capture"]))
            .max(3)
            .optional(),
          resourceScope: z.record(z.string(), z.string().max(512)).optional(),
          ttlSeconds: z.number().int().min(60).max(3_600).optional(),
        })
        .strict(),
    )
    .max(32);
}

function telemetryBase<T extends z.ZodRawShape>(base: T) {
  return {
    ...base,
    title: z.string().trim().min(1).max(200),
    query: z.string().trim().min(1).max(100_000),
    rowLimit: z.number().int().min(1).max(10_000).optional(),
    byteLimit: z
      .number()
      .int()
      .min(1_024)
      .max(64 * 1024 * 1024)
      .optional(),
    timeoutMs: z.number().int().min(100).max(120_000).optional(),
    timezone: boundedOptionalText(128),
    sensitivity: confidentialSensitivity(),
  };
}

function timeRangeSchema() {
  return z
    .object({
      from: z.string().trim().min(1).max(64),
      to: z.string().trim().min(1).max(64),
    })
    .strict();
}

function postHogCaptureSchema<T extends z.ZodRawShape>(base: T) {
  return z
    .object({
      ...telemetryBase(base),
      timeRange: timeRangeSchema().optional(),
      insightId: boundedOptionalText(512),
      filters: z.record(z.string(), z.unknown()).optional(),
      breakdowns: z.array(z.string().trim().min(1).max(512)).max(32).optional(),
      sampling: z.number().positive().max(1).optional(),
    })
    .strict();
}

function betterStackLogsCaptureSchema<T extends z.ZodRawShape>(base: T) {
  return z
    .object({
      ...telemetryBase(base),
      timeRange: timeRangeSchema(),
      sourceId: boundedOptionalText(512),
      copyMode: z.enum(["managed_copy", "source_only"]).optional(),
    })
    .strict();
}

function confidentialSensitivity() {
  return z.enum(["confidential", "restricted"]).optional();
}

function boundedOptionalText(max: number) {
  return z.string().trim().min(1).max(max).optional();
}

function sourceCaptureResult(captured: {
  item: { id: string; title: string };
  revision: { id: string; contentHash: string; capturedAt: string };
}) {
  return {
    sourceItemId: captured.item.id,
    sourceRevisionId: captured.revision.id,
    title: captured.item.title,
    contentHash: captured.revision.contentHash,
    capturedAt: captured.revision.capturedAt,
  };
}

function boundedId() {
  return z.string().trim().min(1).max(256);
}

function decodeBase64Url(value: unknown): Buffer {
  if (typeof value !== "string" || value.includes("=") || !/^[A-Za-z0-9_-]*$/u.test(value))
    throw new Error("sample_body must be canonical unpadded base64url.");
  const body = Buffer.from(value, "base64url");
  if (body.toString("base64url") !== value)
    throw new Error("sample_body must be canonical base64url.");
  return body;
}

function optionalHostId() {
  return boundedId().optional();
}

function text(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}
