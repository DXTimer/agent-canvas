import { handleMaestroHttp } from "./maestro/http";
import type { MaestroService } from "./maestro/service";
import type { ConversationService } from "./sessions/conversation-service";
import { handleWorkHttpRoute } from "./work/inspection-http";

import { createServer } from "node:http";
import { serveControlAsset } from "./control-assets";
import { handleAttentionHttpRoute } from "./attention/http-routes";
import { controlCorsHeaders, handleHumanControlHttpRoute } from "./auth/human-control-http-routes";
import { verifySignedRequestIfRequired } from "./auth/signed-mutations";
import { browserPrincipal } from "./deployment/browser-principal";
import { handleBackupHttpRoute } from "./backup/http-routes";
import { handleCanvasHttpRoute } from "./canvas/http-routes";
import { handleEventsHttpRoute } from "./events/http-routes";
import { handleExternalDataHttpRoute } from "./external-data/http-routes";
import { handleHostHttpRoute } from "./hosts/http-routes";
import { handleIntegrationHttpRoute } from "./integrations/http-routes";
import { handleCredentialBackendHttpRoute } from "./integrations/credential-backend-http-routes";
import { handleIntegrationMcpHttpRoute } from "./integrations/integration-mcp-http-routes";
import { handleIntegrationSetupMcpHttpRoute } from "./integrations/setup-mcp-http-routes";
import { sendJson, sendNotFound, useSessionReadProjection } from "./http";
import { handleSkillsManagerHttpRoute } from "./skills-manager/http-routes";
import type { SkillsManagerService } from "./skills-manager/service";
import { handleLibraryHttpRoute } from "./library/http-routes";
import { handlePreviewHttpRoute } from "./preview/http-routes";
import { handleProjectHttpRoute } from "./projects/http-routes";
import { handleSecretsHttpRoute } from "./secrets/http-routes";
import { handleSecretAccessHttpRoute } from "./secrets/secret-access-http-routes";
import { handleProjectEnvironmentHttpRoute } from "./secrets/project-environment-http-routes";
import { handleSessionHttpRoute } from "./sessions/http-routes";
import { handleSpeechHttpRoute } from "./speech/http-routes";

import { handleSystemHttpRoute } from "./system/http-routes";
import { handleUsageHttpRoute } from "./usage/http-routes";
import { handleContextWorkHttpRoute } from "./work/http-routes";
import { handleAutomationHttpRoute, type AutomationHttpOptions } from "./automations/http-routes";
import { enforceWorkflowRequestBodyLimit, handleWorkflowHttpRoute } from "./workflow/http-routes";
import { handleWorkflowAttentionHttpRoute } from "./workflow/attention-http-routes";
import {
  enforceWorkflowPrimitiveBodyLimit,
  handleWorkflowPrimitiveHttpRoute,
  type WorkflowPrimitiveHttpActions,
} from "./workflow/primitives-http-routes";
import {
  enforceWorkflowExecutionRequestBodyLimit,
  handleWorkflowExecutionHttpRoute,
} from "./workflow/execution-http-routes";
import { handleWorkflowEvaluationComparisonHttpRoute } from "./workflow/evaluation-comparison-http-routes";
import type { WorkflowEvaluationContextRevisionActions } from "./workflow/evaluation-context-revision-actions";
import { handleWorkflowEvaluationContextRevisionHttpRoute } from "./workflow/evaluation-context-revision-http-routes";
import { handleWorkflowEvaluationHttpRoute } from "./workflow/evaluation-http-routes";
import {
  enforceWorkflowExtractionRequestBodyLimit,
  handleWorkflowExtractionHttpRoute,
} from "./workflow/extraction-http-routes";
import { handleWorkflowExtractionMcpHttpRoute } from "./workflow/extraction-mcp-http-route";
import { handleWorkflowAuthoringMcpHttpRoute } from "./workflow/authoring-mcp-http-route";
import {
  enforceWorkflowImprovementRequestBodyLimit,
  handleWorkflowImprovementHttpRoute,
} from "./workflow/improvement-http-routes";
import type { BrowserTargetCatalog } from "./workflow/browser-target-catalog";
import { handleWorkflowBrowserTargetCatalogHttpRoute } from "./workflow/browser-target-catalog-http-route";
import {
  handleWorkflowExternalEventCatalogHttpRoute,
  type WorkflowExternalEventCatalogReadService,
} from "./workflow/workflow-external-event-catalog-http-routes";
import { handleGenericWebhookTriggerV3HttpRoute } from "./workflow/generic-webhook-trigger-v3-http-routes";
import type { GenericWebhookTriggerService } from "./workflow/generic-webhook-trigger-v3";
import type { GenericWebhookTriggerV3Poller } from "./workflow/generic-webhook-trigger-v3-poller";
import { handleWorkflowHeraldManagementHttpRoute } from "./workflow/herald-management-http-routes";
import type { WorkflowHeraldManagementService } from "./workflow/herald-management";

type TrustLookup = (hostId: string) => { publicKey: string; readOnly?: boolean } | undefined;
type BackupRouteActions = Parameters<typeof handleBackupHttpRoute>[0]["actions"];
type SystemRouteActions = Parameters<typeof handleSystemHttpRoute>[0]["actions"];
type HostRouteActions = Parameters<typeof handleHostHttpRoute>[0]["actions"];
type SessionRouteActions = Parameters<typeof handleSessionHttpRoute>[0]["actions"];
type ProjectRouteActions = Parameters<typeof handleProjectHttpRoute>[0]["actions"];
type SecretsRouteActions = Parameters<typeof handleSecretsHttpRoute>[0]["actions"];
type AttentionRouteActions = Parameters<typeof handleAttentionHttpRoute>[0]["actions"];
type SpeechRouteActions = Parameters<typeof handleSpeechHttpRoute>[0]["actions"];
type CanvasRouteActions = Parameters<typeof handleCanvasHttpRoute>[0]["actions"];
type EventsRouteActions = Parameters<typeof handleEventsHttpRoute>[0]["actions"];
type PreviewRouteActions = Parameters<typeof handlePreviewHttpRoute>[0]["actions"];
type LibraryRouteActions = Parameters<typeof handleLibraryHttpRoute>[0]["actions"];
type UsageRouteActions = Parameters<typeof handleUsageHttpRoute>[0]["actions"];
type ExternalDataRouteOptions = Pick<
  Parameters<typeof handleExternalDataHttpRoute>[0],
  | "actions"
  | "contentStore"
  | "materializations"
  | "distribution"
  | "postgres"
  | "notion"
  | "linear"
  | "telemetry"
  | "betterStackUptime"
  | "sourceSearch"
  | "operations"
  | "connectorHosts"
  | "files"
  | "audit"
  | "retention"
  | "stats"
  | "allowedOrigins"
  | "db"
  | "derivatives"
  | "fileImports"
  | "sourceLifecycle"
  | "sourceOrigins"
  | "blobGarbageCollector"
  | "sourceRevisionContent"
  | "storagePressure"
  | "workspaceTransfers"
>;
type IntegrationRouteOptions = Pick<
  Parameters<typeof handleIntegrationHttpRoute>[0],
  | "catalog"
  | "authorizations"
  | "fulfillment"
  | "routeVerification"
  | "installations"
  | "bindingReuse"
  | "fleet"
  | "oauth"
  | "expectedHost"
  | "capabilityGrants"
>;
type HumanControlRouteOptions = Pick<
  Parameters<typeof handleHumanControlHttpRoute>[0],
  | "humanControl"
  | "fulfillment"
  | "oauth"
  | "installations"
  | "bindingReuse"
  | "writeGrants"
  | "credentialBackends"
  | "allowedOrigins"
  | "secretAccess"
  | "projectEnvironments"
>;
type CredentialBackendRouteOptions = Pick<
  Parameters<typeof handleCredentialBackendHttpRoute>[0],
  "profiles" | "allowedOrigins"
>;
type IntegrationMcpRouteOptions = Pick<
  Parameters<typeof handleIntegrationMcpHttpRoute>[0],
  "db" | "broker" | "expectedHost" | "grants" | "capturePostgres" | "captureBetterStackUptime"
>;
type IntegrationSetupMcpRouteOptions = Pick<
  Parameters<typeof handleIntegrationSetupMcpHttpRoute>[0],
  | "expectedHost"
  | "orchestration"
  | "agentWork"
  | "agentSources"
  | "workflowAuthoring"
  | "workflowImprovement"
  | "authenticateAgentSession"
  | "authorizeAgentSession"
  | "credentialBackends"
  | "genericWebhook"
  | "genericWebhookPoller"
  | "workflowHeraldManagement"
  | "automations"
>;
type ContextWorkRouteActions = Parameters<typeof handleContextWorkHttpRoute>[0]["actions"];
type WorkflowRouteActions = Parameters<typeof handleWorkflowHttpRoute>[0]["actions"];
type WorkflowAttentionRouteActions = Parameters<
  typeof handleWorkflowAttentionHttpRoute
>[0]["actions"];
type WorkflowExecutionRouteActions = Parameters<
  typeof handleWorkflowExecutionHttpRoute
>[0]["actions"];
type WorkflowEvaluationRouteActions = Parameters<
  typeof handleWorkflowEvaluationHttpRoute
>[0]["actions"];
type WorkflowEvaluationComparisonRouteActions = Parameters<
  typeof handleWorkflowEvaluationComparisonHttpRoute
>[0]["actions"];
type WorkflowImprovementRouteActions = Parameters<
  typeof handleWorkflowImprovementHttpRoute
>[0]["actions"];
type WorkflowExtractionRoute = Pick<
  Parameters<typeof handleWorkflowExtractionHttpRoute>[0],
  "actions" | "authoring"
>;
type WorkflowExtractionMcpRoute = Omit<
  Parameters<typeof handleWorkflowExtractionMcpHttpRoute>[0],
  "request" | "response" | "url"
>;
type WorkflowAuthoringMcpRoute = Omit<
  Parameters<typeof handleWorkflowAuthoringMcpHttpRoute>[0],
  "request" | "response" | "url"
>;

type DaemonHttpServerOptions = {
  deployment?: import("./deployment/service").DeploymentService;
  bindHost: string;
  port: number;
  getTrustRecord: TrustLookup;
  backupActions: BackupRouteActions;
  systemActions: SystemRouteActions;
  hostActions: HostRouteActions;
  sessionActions: SessionRouteActions;
  projectActions: ProjectRouteActions;
  secretsActions: SecretsRouteActions;
  secretAccess?: Pick<Parameters<typeof handleSecretAccessHttpRoute>[0], "actions" | "endpoint">;
  projectEnvironments?: Parameters<typeof handleProjectEnvironmentHttpRoute>[0]["actions"];
  attentionActions: AttentionRouteActions;
  workActions: Parameters<typeof handleWorkHttpRoute>[0]["actions"];
  maestro?: { service: MaestroService; conversation: ConversationService; ownerId?: () => string };
  speechActions: SpeechRouteActions;
  canvasActions: CanvasRouteActions;
  eventsActions: EventsRouteActions;
  previewActions: PreviewRouteActions;
  libraryActions: LibraryRouteActions;
  skillsManager?: SkillsManagerService;
  usageActions: UsageRouteActions;
  externalData: ExternalDataRouteOptions;
  integrations: IntegrationRouteOptions;
  integrationMcp: IntegrationMcpRouteOptions;
  integrationSetupMcp: IntegrationSetupMcpRouteOptions;
  humanControl: HumanControlRouteOptions;
  credentialBackends: CredentialBackendRouteOptions;
  contextWorkActions: ContextWorkRouteActions;
  automations?: AutomationHttpOptions;
  workflowActions: WorkflowRouteActions;
  workflowAttentionActions?: WorkflowAttentionRouteActions;
  workflowExecutionActions?: WorkflowExecutionRouteActions;
  workflowPrimitives?: WorkflowPrimitiveHttpActions;
  workflowEvaluationActions?: WorkflowEvaluationRouteActions;
  workflowEvaluationComparisonActions?: WorkflowEvaluationComparisonRouteActions;
  workflowEvaluationContextRevisionActions?: WorkflowEvaluationContextRevisionActions;
  workflowImprovementActions?: WorkflowImprovementRouteActions;
  workflowExtraction?: WorkflowExtractionRoute;
  workflowExtractionMcp?: WorkflowExtractionMcpRoute;
  workflowAuthoringMcp?: WorkflowAuthoringMcpRoute;
  workflowBrowserTargetCatalog?: BrowserTargetCatalog;
  workflowExternalEventCatalog?: WorkflowExternalEventCatalogReadService;
  genericWebhookTriggerV3?: GenericWebhookTriggerService;
  genericWebhookTriggerV3Poller?: GenericWebhookTriggerV3Poller;
  workflowHeraldManagement?: WorkflowHeraldManagementService;
};

export function createDaemonHttpServer({
  deployment,
  bindHost,
  port,
  getTrustRecord,
  backupActions,
  systemActions,
  hostActions,
  sessionActions,
  projectActions,
  secretsActions,
  secretAccess,
  projectEnvironments,
  attentionActions,
  workActions,
  maestro,
  speechActions,
  canvasActions,
  eventsActions,
  previewActions,
  libraryActions,
  skillsManager,
  usageActions,
  externalData,
  integrations,
  integrationMcp,
  integrationSetupMcp,
  humanControl,
  credentialBackends,
  contextWorkActions,
  automations,
  workflowActions,
  workflowAttentionActions,
  workflowExecutionActions,
  workflowPrimitives,
  workflowEvaluationActions,
  workflowEvaluationComparisonActions,
  workflowEvaluationContextRevisionActions,
  workflowImprovementActions,
  workflowExtraction,
  workflowExtractionMcp,
  workflowAuthoringMcp,
  workflowBrowserTargetCatalog,
  workflowExternalEventCatalog,
  genericWebhookTriggerV3,
  genericWebhookTriggerV3Poller,
  workflowHeraldManagement,
}: DaemonHttpServerOptions) {
  return createServer(async (request, response) => {
    const url = new URL(
      request.url ?? "/",
      `http://${request.headers.host ?? `${bindHost}:${port}`}`,
    );
    // Older clients do not understand read-view replay fences. Signed peers and
    // explicit local reads may transfer checkpoints and always keep them whole.
    if (
      url.searchParams.get("runtime_state") === "read" &&
      !request.headers["x-agent-canvas-host-id"] &&
      url.searchParams.get("scope") !== "local"
    )
      useSessionReadProjection(response);
    const browserOrigin = String(request.headers.origin ?? "");
    if (
      browserOrigin &&
      !(externalData?.allowedOrigins ?? []).includes(browserOrigin) &&
      !(humanControl?.allowedOrigins ?? []).includes(browserOrigin) &&
      !browserPrincipal(request)
    ) {
      sendJson(response, { error: "Browser origin is not allowed." }, 403);
      return;
    }

    if (request.method === "OPTIONS") {
      if (
        url.pathname.startsWith("/api/project-environments") ||
        url.pathname.startsWith("/api/project-environment-mutations")
      ) {
        const origin = String(request.headers.origin ?? "");
        if (!humanControl.allowedOrigins.includes(origin)) {
          sendJson(response, { error: "Project environment origin is not allowed." }, 403);
          return;
        }
        response.writeHead(204, {
          ...controlCorsHeaders(origin),
          "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
        });
        response.end();
        return;
      }
      if (url.pathname.startsWith("/api/file-imports")) {
        const origin = String(request.headers.origin ?? "");
        if (!externalData.allowedOrigins.includes(origin)) {
          sendJson(response, { error: "File import origin is not allowed." }, 403);
          return;
        }
        response.writeHead(204, {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
          "access-control-allow-headers":
            "content-type,content-range,x-agent-canvas-upload-capability,x-agent-canvas-actor-id",
          vary: "Origin",
        });
        response.end();
        return;
      }
      if (
        url.pathname.startsWith("/api/human-control") ||
        url.pathname.startsWith("/api/credential-backends")
      ) {
        const origin = String(request.headers.origin ?? "");
        if (!humanControl.allowedOrigins.includes(origin)) {
          sendJson(response, { error: "Human-control origin is not allowed." }, 403);
          return;
        }
        response.writeHead(204, controlCorsHeaders(origin));
        response.end();
        return;
      }
      if (
        url.pathname.startsWith("/api/content/blobs/") ||
        url.pathname.startsWith("/api/source-revision-resources/") ||
        url.pathname.startsWith("/api/source-derived-resources/")
      ) {
        const origin = String(request.headers.origin ?? "");
        if (!externalData.allowedOrigins.includes(origin)) {
          sendJson(response, { error: "Content blob origin is not allowed." }, 403);
          return;
        }
        response.writeHead(204, {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "GET,HEAD,OPTIONS",
          "access-control-allow-headers": "content-type,range",
          vary: "Origin",
        });
        response.end();
        return;
      }
      if (url.pathname.startsWith("/api/backups")) {
        const origin = String(request.headers.origin ?? "");
        if (!externalData.allowedOrigins.includes(origin)) {
          sendJson(response, { error: "Backup origin is not allowed." }, 403);
          return;
        }
        response.writeHead(204, {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "GET,POST,PATCH,OPTIONS",
          "access-control-allow-headers": "content-type",
          vary: "Origin",
        });
        response.end();
        return;
      }
      response.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        "access-control-allow-headers":
          "content-type,content-range,x-agent-canvas-upload-capability,x-agent-canvas-actor-id,x-agent-canvas-host-id,x-agent-canvas-timestamp,x-agent-canvas-nonce,x-agent-canvas-signature",
      });
      response.end();
      return;
    }

    if (isFileImportContentUpload(request.method, url.pathname)) {
      const signedHostId = request.headers["x-agent-canvas-host-id"];
      if (signedHostId || !isLoopbackAddress(request.socket.remoteAddress)) {
        // Signed mutation verification currently canonicalizes JSON bodies.
        // Binary upload bytes therefore remain a loopback control-app boundary
        // until a byte-preserving signed streaming verifier is introduced.
        sendJson(response, { error: "Binary file upload is restricted to loopback control." }, 403);
        return;
      }
    }

    try {
      // Bound workflow bodies before signature verification reads them: the
      // verifier canonicalizes the body with the generic 64MB ceiling, so a
      // route-level limit alone would arrive after the allocation it forbids.
      await enforceWorkflowRequestBodyLimit(request, url);
      await enforceWorkflowExecutionRequestBodyLimit(request, url);
      await enforceWorkflowPrimitiveBodyLimit(request, url);
      await enforceWorkflowImprovementRequestBodyLimit(request, url);
      await enforceWorkflowExtractionRequestBodyLimit(request, url);

      // Read authorization uses the caller host identity for sensitivity
      // policy. Authenticate every non-local request (and any request that
      // presents signing headers), not just mutations, so that identity cannot
      // be forged on a blob or resource GET. Route handlers must not repeat this
      // verification: replay protection consumes the nonce once per HTTP request.
      if (!browserPrincipal(request))
        await verifySignedRequestIfRequired(request, url, getTrustRecord);
      const dispatch = async () => {
        if (
          await handleSkillsManagerHttpRoute({
            request,
            response,
            url,
            service: skillsManager,
            readOnlyCaller: getTrustRecord(String(request.headers["x-agent-canvas-host-id"] ?? ""))
              ?.readOnly,
          })
        )
          return;
        if (
          workflowPrimitives &&
          (await handleWorkflowPrimitiveHttpRoute({
            request,
            response,
            url,
            actions: workflowPrimitives,
          }))
        )
          return;

        if (
          maestro &&
          (await handleMaestroHttp(
            request,
            response,
            url,
            maestro.service,
            maestro.conversation,
            humanControl.allowedOrigins,
            maestro.ownerId?.(),
          ))
        )
          return;
        // Retired Root credentials cannot reach a replacement or generic MCP handler.
        if (
          url.pathname === "/mcp/root" ||
          url.pathname.startsWith("/api/root/") ||
          url.pathname.startsWith("/api/supervision/")
        ) {
          sendNotFound(response);
          return;
        }
        if (
          url.pathname.startsWith("/api/work/inspection") &&
          (await handleWorkHttpRoute({
            request,
            response,
            url,
            actions: workActions,
            allowedOrigins: humanControl.allowedOrigins,
          }))
        )
          return;
        if (
          secretAccess &&
          (await handleSecretAccessHttpRoute({
            request,
            response,
            url,
            ...secretAccess,
            getTrustRecord,
          }))
        )
          return;
        if (
          projectEnvironments &&
          (await handleProjectEnvironmentHttpRoute({
            request,
            response,
            url,
            actions: projectEnvironments,
            allowedOrigins: humanControl.allowedOrigins,
          }))
        )
          return;

        if (
          workflowBrowserTargetCatalog &&
          (await handleWorkflowBrowserTargetCatalogHttpRoute({
            request,
            response,
            url,
            catalog: workflowBrowserTargetCatalog,
          }))
        ) {
          return;
        }

        if (
          workflowExternalEventCatalog &&
          (await handleWorkflowExternalEventCatalogHttpRoute({
            request,
            response,
            url,
            service: workflowExternalEventCatalog,
          }))
        ) {
          return;
        }

        if (
          workflowHeraldManagement &&
          (await handleWorkflowHeraldManagementHttpRoute({
            request,
            response,
            url,
            service: workflowHeraldManagement,
          }))
        ) {
          return;
        }

        if (
          genericWebhookTriggerV3 &&
          (await handleGenericWebhookTriggerV3HttpRoute({
            request,
            response,
            url,
            service: genericWebhookTriggerV3,
            poller: genericWebhookTriggerV3Poller,
          }))
        ) {
          return;
        }

        if (
          workflowAttentionActions &&
          (await handleWorkflowAttentionHttpRoute({
            request,
            response,
            url,
            actions: workflowAttentionActions,
          }))
        ) {
          return;
        }

        if (
          workflowExecutionActions &&
          (await handleWorkflowExecutionHttpRoute({
            request,
            response,
            url,
            actions: workflowExecutionActions,
            primitives: workflowPrimitives,
          }))
        ) {
          return;
        }

        if (
          workflowExtraction &&
          (await handleWorkflowExtractionHttpRoute({
            request,
            response,
            url,
            ...workflowExtraction,
          }))
        ) {
          return;
        }

        if (
          workflowEvaluationContextRevisionActions &&
          (await handleWorkflowEvaluationContextRevisionHttpRoute({
            request,
            response,
            url,
            actions: workflowEvaluationContextRevisionActions,
          }))
        ) {
          return;
        }

        if (
          workflowEvaluationComparisonActions &&
          (await handleWorkflowEvaluationComparisonHttpRoute({
            request,
            response,
            url,
            actions: workflowEvaluationComparisonActions,
          }))
        ) {
          return;
        }

        if (
          workflowEvaluationActions &&
          (await handleWorkflowEvaluationHttpRoute({
            request,
            response,
            url,
            actions: workflowEvaluationActions,
          }))
        ) {
          return;
        }

        if (
          workflowImprovementActions &&
          (await handleWorkflowImprovementHttpRoute({
            request,
            response,
            url,
            actions: workflowImprovementActions,
          }))
        ) {
          return;
        }

        // The workflow handler owns its whole namespace, so it is dispatched first
        // and an unmatched /api/workflows path never falls through to unrelated
        // subsystems.
        if (
          await handleWorkflowHttpRoute({
            request,
            response,
            url,
            actions: workflowActions,
          })
        ) {
          return;
        }

        if (
          workflowExtractionMcp &&
          (await handleWorkflowExtractionMcpHttpRoute({
            request,
            response,
            url,
            ...workflowExtractionMcp,
          }))
        ) {
          return;
        }

        if (
          workflowAuthoringMcp &&
          (await handleWorkflowAuthoringMcpHttpRoute({
            request,
            response,
            url,
            ...workflowAuthoringMcp,
          }))
        )
          return;

        if (
          await handleIntegrationSetupMcpHttpRoute({
            request,
            response,
            url,
            ...integrationSetupMcp,
          })
        ) {
          return;
        }

        if (
          await handleIntegrationMcpHttpRoute({
            request,
            response,
            url,
            ...integrationMcp,
          })
        ) {
          return;
        }

        if (
          automations &&
          (await handleAutomationHttpRoute({ request, response, url, options: automations }))
        )
          return;

        if (
          await handleContextWorkHttpRoute({
            request,
            response,
            url,
            actions: contextWorkActions,
          })
        ) {
          return;
        }

        if (
          await handleCredentialBackendHttpRoute({
            request,
            response,
            url,
            ...credentialBackends,
          })
        ) {
          return;
        }

        if (
          await handleHumanControlHttpRoute({
            request,
            response,
            url,
            ...humanControl,
          })
        ) {
          return;
        }

        if (
          await handleBackupHttpRoute({
            request,
            response,
            url,
            actions: backupActions,
            allowedOrigins: externalData.allowedOrigins,
          })
        ) {
          return;
        }

        if (
          await handleSystemHttpRoute({
            request,
            response,
            url,
            actions: systemActions,
          })
        ) {
          return;
        }

        if (
          await handleHostHttpRoute({
            request,
            response,
            url,
            actions: hostActions,
          })
        ) {
          return;
        }

        if (
          await handleSessionHttpRoute({
            request,
            response,
            url,
            actions: sessionActions,
          })
        ) {
          return;
        }

        if (
          await handleProjectHttpRoute({
            request,
            response,
            url,
            actions: projectActions,
          })
        ) {
          return;
        }

        if (
          await handleSecretsHttpRoute({
            request,
            response,
            url,
            actions: secretsActions,
          })
        ) {
          return;
        }

        if (
          await handleAttentionHttpRoute({
            request,
            response,
            url,
            actions: attentionActions,
          })
        ) {
          return;
        }

        if (
          await handleSpeechHttpRoute({
            request,
            response,
            url,
            actions: speechActions,
          })
        ) {
          return;
        }

        if (
          await handleCanvasHttpRoute({
            request,
            response,
            url,
            actions: canvasActions,
          })
        ) {
          return;
        }

        if (
          await handleEventsHttpRoute({
            request,
            response,
            url,
            actions: eventsActions,
          })
        ) {
          return;
        }

        if (
          await handlePreviewHttpRoute({
            request,
            response,
            url,
            actions: previewActions,
          })
        ) {
          return;
        }

        if (
          await handleUsageHttpRoute({
            request,
            response,
            url,
            actions: usageActions,
            sessionScope: () => deployment?.visibleSessionScope(),
          })
        ) {
          return;
        }

        if (
          await handleIntegrationHttpRoute({
            request,
            response,
            url,
            ...integrations,
          })
        ) {
          return;
        }

        if (
          await handleExternalDataHttpRoute({
            request,
            response,
            url,
            getTrustRecord,
            ...externalData,
          })
        ) {
          return;
        }

        if (
          await handleLibraryHttpRoute({
            request,
            response,
            url,
            actions: libraryActions,
          })
        ) {
          return;
        }

        if (await serveControlAsset(request, response)) return;
        sendNotFound(response);
      };
      if (deployment) await deployment.serve(request, response, url, dispatch);
      else await dispatch();
    } catch (error) {
      // A relayed stream can fail after sending its headers. Close it so the
      // client reconnects; trying to send JSON again would terminate the daemon.
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status =
        typeof error === "object" && error && "status" in error ? Number(error.status) : 500;
      const browser = browserPrincipal(request);
      if (browser)
        console.warn(
          JSON.stringify({
            event: "browser_operation_denied_or_failed",
            memberId: browser.memberId,
            method: request.method,
            status,
          }),
        );
      const metadata =
        typeof error === "object" && error
          ? {
              ...(typeof (error as { code?: unknown }).code === "string"
                ? { code: (error as { code: string }).code }
                : {}),
              ...(typeof (error as { details?: unknown }).details === "object"
                ? { details: (error as { details: unknown }).details }
                : {}),
            }
          : {};
      sendJson(
        response,
        { error: error instanceof Error ? error.message : String(error), ...metadata },
        status,
      );
    }
  });
}

export function isFileImportContentUpload(method: string | undefined, pathname: string) {
  return method === "PUT" && /^\/api\/file-imports\/[^/]+\/files\/[^/]+\/content$/.test(pathname);
}

function isLoopbackAddress(address: string | undefined) {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address?.startsWith("127.") === true ||
    address?.startsWith("::ffff:127.") === true
  );
}
