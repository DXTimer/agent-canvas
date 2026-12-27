import { createSkillsManagerCatalog } from "./skills-manager/catalog";
import { createSkillsManagerService } from "./skills-manager/service";
import { createMaestroService, type MaestroService } from "./maestro/service";
import { readMaestro } from "./maestro/store";
import type { MaestroConversation } from "@agent-canvas/shared";
let maestroService: MaestroService | undefined;
import { createRuntimeEventBenchmark } from "./system/runtime-event-benchmark";
import { canonicalReviewEvents, canonicalRootTurnHistory } from "./sessions/canonical-read-views";
import { createRuntimeEventCoalescer } from "./system/runtime-event-coalescer";
import { createCommittedRuntimeEvents } from "./system/committed-runtime-events";

import { createWorkInspectionActions } from "./work/inspection";

import {
  canonicalWorkflowJson,
  workflowPrimitiveWebhookPorts,
  runtimeObservationInvalidations,
} from "@agent-canvas/shared";
import { createWorkflowScriptRuntimeRecovery } from "./workflow/script-runtime-recovery";
import { WORKFLOW_SCRIPT_RUNTIME_RECONCILER } from "./workflow/script-runtime-recovery-contract";
import {
  authoritativeNativeBinding,
  permitsLegacyIdentityBackfill,
  persistNativeIdentity,
} from "./sessions/provider-runtime/native-session-identity";
import { repairClaudePlaceholderIdentities } from "./sessions/provider-runtime/claude-sdk/claude-placeholder-repair";
import { createSessionStopFence } from "./sessions/session-stop-fence";
import { hasUnsettledConversationStop } from "./sessions/stopped-conversation-guard";
import { providerInstanceConfigDigest } from "./sessions/provider-runtime/provider-launch-expectation";
import { codexRelocationHarnessForInstance } from "./sessions/provider-runtime/codex-app-server/codex-relocation-harness";
import { createConversationRelocation } from "./sessions/conversation-relocation";
import { conversationHasActiveChildWork } from "./sessions/conversation-child-work";
import {
  retainedProviderDiagnostics,
  withRetainedProviderDiagnostics,
} from "./sessions/provider-runtime/retained-diagnostics";
import { conversationOperations } from "./sessions/conversation-operations";
import { enrichConversationAnswerResolution } from "./sessions/conversation-answers";
import { assertHostProtocol } from "./sessions/host-protocol";
import { createProviderContinuationHttpHandler } from "./sessions/provider-continuation-http";
import { createClaudeSessionDiscovery } from "./sessions/discovery/claude-session-discovery";
import { createBrowserGateway, googleBrowserOAuth } from "./deployment/browser-gateway";
import { browserConfiguration } from "./deployment/browser-config";
import { createTailnetFleetListener } from "./system/tailnet-fleet-listener";
import { listManagedClaudeDiscoverySessions } from "./sessions/discovery/managed-claude-sessions";
import { defaultClaudeDiscoveryProfile } from "./sessions/discovery/claude-telemetry-readers";
import { validateClaudeDiscoveryAdoption } from "./sessions/discovery/claude-discovery-adoption";
import { createClaudeDiscoveryHttpHandler } from "./sessions/discovery/http";
import { stopClaudeBackgroundSession } from "./sessions/discovery/claude-background-stop";
import { createSessionCanvasNode } from "./canvas/session-nodes";
import { ensureDefaultCanvas } from "./canvas/store";
import { runClaudeHistoryWorker } from "./sessions/provider-runtime/claude-sdk/claude-history-worker";
import { createClaudeSubscriptionsHttp } from "./claude-subscriptions/http";
import { CodexRuntimeService } from "./codex-runtime/service";
import { createCodexRuntimeHttp } from "./codex-runtime/http";
import { refreshCapabilities } from "./system/capabilities";
import { NativeClaudeCredentialStore } from "./claude-subscriptions/native-store";
import { createClaudeSubscriptionProvider } from "./claude-subscriptions/provider";
import { ClaudeSubscriptionsService } from "./claude-subscriptions/service";
import {
  preflightAuthoringDirectory,
  preflightClaudeAuthoringExecutable,
} from "./workflow/authoring-provider-preflight";
import { linkedSourceControlPullRequests } from "./pull-requests/source-control-associations";
import { enqueuePullRequestCandidate } from "./pull-requests/store";
import { cleanupConversationAttachments } from "./sessions/conversation-attachment-cleanup";
import { runtimeEventChunks } from "./sessions/runtime-event-chunks";
import { createConversationPreparationHttpHandler } from "./sessions/conversation-preparation-http";
import type { ServerResponse } from "node:http";
import { EventEmitter } from "node:events";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { createDaemonAttentionActions } from "./attention/daemon-attention-actions";
import { createBackupActions } from "./backup/actions";
import { createPreviewActions, createPreviewTick } from "./preview/actions";
import { canonicalRoot } from "./preview/environment";
import { createBootstrapActions } from "./bootstrap/actions";
import { listBootstrapCache } from "./bootstrap/cache-store";
import { createFleetBackupActions } from "./backup/fleet-actions";
import { createContentBackupRouteActions } from "./backup/content-backup-route-actions";
import { createScheduledBackupService } from "./backup/scheduled-backup-service";
import { createContentBearingBackup } from "./backup/content-archive";
import { createDaemonCanvasActions } from "./canvas/daemon-canvas-actions";
import {
  backfillClaudeArtifactHarnessOutputs,
  backfillClaudePlanHarnessOutputs,
} from "./canvas/harness-outputs";
import { buildContextPackage, resolveContextScope } from "./canvas/context-packages";
import {
  bindHost,
  contentDir,
  dataDir,
  daemonVersion,
  dbPath,
  ensureDaemonDirectories,
  port,
  rawEventDir,
  repoRoot,
  runtimeDir,
  materializationDir,
  humanControlOrigins,
  releaseDistDir,
  workflowAuthoringWorkspaceDir,
} from "./config";
import { createContextCleanupActions } from "./contexts/cleanup-actions";
import { createWorkspaceCleanupManager } from "./contexts/cleanup-queue";
import { createFleetContextCleanupActions } from "./contexts/fleet-cleanup-actions";
import { markServing, reportWriteCensus } from "./db/write-census";
import { openDaemonConnection } from "./db/busy-timeout";
import { createAutomationStore } from "./automations/store";
import { createAutomationExecution } from "./automations/execution";
import { createAutomationService, type AutomationService } from "./automations/service";
import { automationPrecheckChild } from "./automations/precheck";
import { latestMigrationId } from "./db/migrations";
import { initializeDaemonDatabase } from "./db/schema";
import { createWorkerDbClient } from "./db/worker/db-client";
import {
  SLOW_STATEMENT_DEFAULT_THRESHOLD_MS,
  installSlowStatementLog,
} from "./db/slow-statement-log";
import { startEventLoopStallLog } from "./system/event-loop-stall-log";
import { createSerialQueue } from "./system/serial-queue";
import { createAwaitedRuntimeEventIngress } from "./system/runtime-event-ingress";
import { createStartupScheduler } from "./system/startup-scheduler";
import { commandPath } from "./system/commands";
import { createCodexJsonLineIngestor } from "./runtime/codex-json-line-ingestion";
import { createDaemonSecretActions } from "./secrets/daemon-secret-actions";
import { createSessionContextResolver } from "./sessions/context-resolution";

import { createSpeechStore } from "./speech/store";
import {
  createRenditionService,
  RENDITION_TIMELINE_EVENT_WINDOW,
  timelineTurnsFromRuntimeEvents,
} from "./speech/rendition-service";

import { createClaudePtySessionRunner } from "./sessions/claude-pty-session-runner";
import {
  normalizeClaudeProfileHome,
  prepareClaudeRuntime,
} from "./sessions/provider-runtime/claude/claude-runtime-context";
import { createClaudePtyProfileBindings } from "./sessions/provider-runtime/claude/claude-profile-bindings";
import {
  createCodexPtySessionRunner,
  type CodexPtySessionOptions,
} from "./sessions/codex-pty-session-runner";
import { createSessionApprovalActions } from "./sessions/approval-actions";
import { createApprovalLifecycleService } from "./sessions/approval-lifecycle-service";
import { approvalAttentionItem, getApproval } from "./sessions/approval-lifecycle-store";
import { createSessionSearchActions } from "./sessions/search-actions";
import { createSessionDeletionActions } from "./sessions/deletion-actions";
import { createSessionDispositionActions } from "./sessions/disposition-actions";
import { buildSessionContextSnapshot } from "./sessions/context-snapshot";
import { createSessionEventRecorder } from "./sessions/event-recorder";
import { createSessionFollowUpActions } from "./sessions/follow-up-actions";
import { createSessionLifecycleActions } from "./sessions/lifecycle-actions";
import { createSessionAllocationAction } from "./sessions/allocation-action";
import { createLaunchProgressRegistry } from "./sessions/launch-progress-registry";
import { createSessionLaunchManager } from "./sessions/launch-queue";
import { createSessionRelocationController } from "./sessions/relocation-controller";
import { createRelocationRollbackAuthority } from "./sessions/relocation-rollback-authority";
import { getActiveSessionRelocation } from "./sessions/relocation-store";
import {
  createConcreteSessionWorkspaceRelocator,
  createWorkspaceTransferService,
} from "./sessions/workspace-transfer";
import {
  createClaudeSessionRelocator,
  latestLocalClaudeInterruptionReceipt,
  localClaudeRelocationVersions,
  waitForLocalClaudeTranscriptStable,
} from "./sessions/claude-session-relocator";
import { quiesceClaudePtySession } from "./sessions/claude-relocation-quiesce";
import { createRoutedSessionCheckpointRelocator } from "./sessions/routed-session-relocator";
import {
  createProviderRelocationTargetService,
  createRemoteSessionCheckpointRelocator,
  providerInstanceDescriptor,
} from "./sessions/provider-relocation-rpc";
import { createRelocatedClaudeSessionStores } from "./sessions/relocated-claude-session-stores";
import { materializeClaudePtySession } from "./sessions/claude-relocation-session-store";
import { recoverOrphanTerminalSession } from "./sessions/orphan-terminal-store";
import { createSessionReadModel } from "./sessions/read-model";
import { createRemoteSessionLookup } from "./sessions/remote-session-lookup";
import { createRelocationRuntimeRegistry } from "./sessions/relocation-runtime-registry";
import { createLibraryOverlayPreparation } from "./sessions/library-overlay-preparation";
import { createSessionLibraryOverlayAmendActions } from "./sessions/library-overlay-amend-actions";
import { createRuntimeEventReadActions } from "./sessions/runtime-event-read-actions";
import { createOpenCodeProvider } from "./sessions/provider-runtime/opencode/opencode-provider";
import {
  NATIVE_DRIVER_PRESETS,
  withProviderDriverDefaults,
} from "./sessions/provider-runtime/provider-driver-presets";
import { createConversationService } from "./sessions/conversation-service";
import { createConversationHttpHandler } from "./sessions/conversation-http";
import { createSessionDiffActions } from "./sessions/diff-actions";
import { createSessionReviewActions } from "./sessions/review-actions";
import { createSessionResumeActions } from "./sessions/resume-actions";
import { createWorkspaceReprovisionActions } from "./sessions/workspace-reprovision-actions";
import { reprovisionSessionWorktree } from "./sessions/worktree-context";
import { createSessionRenameActions } from "./sessions/rename-actions";
import { createPersistentRuntimeEventBuffer } from "./sessions/runtime-event-persistence";
import { publishRuntimeEventDeltas } from "./sessions/runtime-event-deltas";
import { createSessionStopActions } from "./sessions/stop-actions";
import { createSessionWorkspaceCopyRemovalActions } from "./sessions/workspace-copy-removal-actions";
import {
  removeSessionLibraryOverlay,
  clearSessionLibraryOverlay,
  sessionLibraryOverlayRuntime,
} from "./sessions/session-library-overlay";
import {
  createRuntimeAdapterDispatch,
  type RuntimeAdapterHandler,
} from "./sessions/runtime-adapter-dispatch";
import { createRuntimeAdapterHandlers } from "./sessions/runtime-adapter-handlers";
import {
  fleetSessionPage as mergeFleetSessionPage,
  sessionPageSearchParams,
} from "./sessions/fleet-page";
import {
  CliRuntimeProvider,
  createCliRuntimeProvider,
} from "./sessions/provider-runtime/cli-runtime-provider";
import {
  CodexAppServerProvider,
  createCodexAppServerProvider,
} from "./sessions/provider-runtime/codex-app-server/codex-app-server-provider";
import { createCodexSessionCheckpointRelocator } from "./sessions/provider-runtime/codex-app-server/codex-session-checkpoint-relocator";
import { createClaudeSdkProvider } from "./sessions/provider-runtime/claude-sdk/claude-sdk-provider";
import {
  createProviderService,
  type ProviderBindingStore,
} from "./sessions/provider-runtime/provider-service";
import { createSessionTerminalInputActions } from "./sessions/terminal-input-actions";
import { createSessionTerminalLogActions } from "./sessions/terminal-log-actions";
import { recoverStructuredProviderSessions as recoverStructuredProviderSessionsFromStore } from "./sessions/structured-provider-recovery";
import { createProviderInstanceCrud } from "./sessions/provider-instance-crud";
import { createClaudeProfileStatusService } from "./sessions/provider-runtime/claude/claude-profile-status-service";
import { createClaudeProfileObservationHost } from "./sessions/provider-runtime/claude/claude-profile-observation-host";
import { createClaudeProfileProbe } from "./sessions/provider-runtime/claude/claude-profile-probe";
import { createProviderProfilesHttp } from "./sessions/provider-profiles-http";
import {
  deleteProviderSessionBinding,
  ensureProviderInstance,
  getSession as getStoredSession,
  insertSession as insertSessionIntoStore,
  listActiveTerminalSessions,
  listActiveSessionContextIds,
  listProviderInstances,
  listRecentEvents,
  listSessionReviewEvents as listSessionReviewEventsFromStore,
  listClaudeHarnessBackfillCandidates,
  listProviderSessionBindings,
  getProviderInstance,
  getProviderSessionBinding,
  mergeProviderSessionBindingRuntimePayload,
  markSessionContextRemoved,
  markSessionWorkspaceCopyRemoved as markStoredSessionWorkspaceCopyRemoved,
  updateProviderSessionBindingStatus,
  updateSessionContextSnapshotsForContext,
  updateSessionDisposition as updateSessionDispositionInStore,
  updateSessionLaunchOptions,
  updateSessionTitle as updateSessionTitleInStore,
  upsertProviderSessionBinding,
} from "./sessions/store";
import {
  clearUsageReconciliationCursors,
  readUsageReconciliationCursors,
  writeUsageReconciliationCursor,
} from "./usage/reconciliation-cursor";
import { createUsageBackfillActions } from "./usage/backfill";
import { recordRuntimeEventUsage } from "./usage/runtime-event-usage";
import { fleetUsagePage as mergeFleetUsagePage } from "./usage/fleet-page";
import { fleetUsageSummary as mergeFleetUsageSummary } from "./usage/fleet-summary";
import { usageSearchParams } from "./usage/filters";
import { listUsagePage as listUsagePageFromStore, summarizeUsage } from "./usage/query-store";
import { fetchText, RemoteHttpError } from "./http-client";
import { httpError, readBoundedRawBody, REQUEST_BODY_LIMIT_BYTES } from "./http";
import { LocalReviewService } from "./code-review/service";
import { createCodeReviewHttpHandler } from "./code-review/http-routes";
import { SourceControlService } from "./source-control/service";
import { SourceControlViewStore } from "./source-control/repository-actions";
import { createWorkspaceMutationFence } from "./sessions/workspace-mutation-fence";
import {
  getConversationSubmission,
  conversationActiveTurn,
  listPendingConversationSubmissions,
} from "./sessions/conversation-store";
import { createDaemonHttpServer } from "./http-server";
import { DeploymentStore } from "./deployment/store";
import { DeploymentService } from "./deployment/service";
import { ChatGptAccountsService } from "./deployment/chatgpt-accounts";
import { deploymentActor } from "./deployment/actor";
import { createWorkflowActions } from "./workflow/actions";
import { createWorkflowAuthoringProposalStore } from "./workflow/authoring-proposals";
import { prepareWorkflowAuthoringInstructions } from "./workflow/authoring-instructions";
import { createWorkflowAttentionReadModel } from "./workflow/attention-read-model";
import {
  createWorkflowAgentRuntime,
  readWorkspaceProbe,
  type WorkflowAgentRuntime,
} from "./workflow/agent-runtime";
import { createWorkflowAgentExecutionStore } from "./workflow/agent-runtime-store";
import { createWorkflowExecutionActions } from "./workflow/execution-actions";
import { createWorkflowExecutionStore } from "./workflow/execution-store";
import { createWorkflowControlProductionBridge } from "./workflow/control-runtime-production";
import { createWorkflowControlRuntimeLifecycle } from "./workflow/control-runtime-lifecycle";
import { listGitHubExternalEventCatalogCandidates } from "./workflow/github-external-event-catalog";
import { createWorkflowInvocationExecutionController } from "./workflow/invocation-execution-controller";
import { createWorkflowInvocationOrchestrator } from "./workflow/invocation-orchestrator";
import { createWorkflowInvocationRootLauncher } from "./workflow/invocation-root-launcher";
import { createWorkflowInvocationStore } from "./workflow/invocation-store";
import {
  resolveWorkflowAssets,
  resolveWorkflowCapabilities,
} from "./workflow/execution-dependencies";
import { createWorkflowExecutionProfileStore } from "./workflow/execution-profile-store";
import { resolveWorkflowExecutionProfile } from "./workflow/execution-profile-resolution";
import { createWorkflowEvaluationComparisonActions } from "./workflow/evaluation-comparison-actions";
import { createWorkflowEvaluationComparisonService } from "./workflow/evaluation-comparison-service";
import { createWorkflowEvaluationContextRevisionActions } from "./workflow/evaluation-context-revision-actions";
import { createWorkflowEvaluationActions } from "./workflow/evaluation-actions";
import { createWorkflowEvaluationService } from "./workflow/evaluation-service";
import {
  WORKFLOW_AGENT_RUNTIME_RECONCILER,
  createWorkflowAgentRuntimeRecoveryCoordinator,
} from "./workflow/agent-runtime-recovery";
import { createWorkflowDependencyRecoveryCoordinator } from "./workflow/dependency-recovery";
import { createWorkflowExtractionActions } from "./workflow/extraction-actions";
import {
  bindWorkflowExtractionBeforeProviderStart,
  createWorkflowExtractionAuthoring,
} from "./workflow/extraction-authoring";
import { createWorkflowExtractionStore } from "./workflow/extraction-store";
import {
  GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT,
  GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT_V2,
  createStoredGitHubWorkflowTriggerBindingResolver,
  type GitHubWorkflowTriggerBinding,
} from "./workflow/github-trigger-adapter";
import { createGitHubReviewSnapshotPort } from "./workflow/github-review-action-port";
import {
  createLocalBrowserArtifactVerifier,
  createLocalBrowserArtifactWriter,
} from "./workflow/browser-artifact-writer";
import {
  browserProductionConfigurationFromEnvironment,
  createBrowserProductionComponents,
} from "./workflow/browser-production";
import { createBrowserTargetCatalog } from "./workflow/browser-target-catalog";
import { createBrowserReviewActionRegistration } from "./workflow/browser-review-actions";
import { createWorkflowExternalEventCatalogReadService } from "./workflow/workflow-external-event-catalog-http-routes";
import {
  createWorkflowImprovementActions,
  createWorkflowImprovementSourceAccess,
  createWorkflowSourceAccess,
} from "./workflow/improvement-actions";
import { createWorkflowImprovementStore } from "./workflow/improvement-store";
import {
  createReviewActionRegistrations,
  type RepositoryActionContextPort,
} from "./workflow/review-actions";
import { createWorkflowScheduler } from "./workflow/scheduler";
import { createWorkflowPrimitivesStore } from "./workflow/primitives-store";
import { createWorkflowScriptRuntime } from "./workflow/script-runtime";
import { createWorkflowPrimitiveScheduleWorker } from "./workflow/primitive-schedule-worker";
import { createWorkflowPrimitiveAgentAccess } from "./workflow/primitive-agent-access";
import {
  createWorkflowPrimitiveScriptAccess,
  assertWorkflowScriptAttemptActive,
} from "./workflow/primitive-script-access";
import { createWorkflowPrimitiveAuthoringAccess } from "./workflow/primitive-authoring-access";
import { createWorkflowScriptChecks } from "./workflow/script-checks";
import { WORKFLOW_BUILTIN_CHECK_PROFILES } from "./workflow/script-check-profiles";
import { createWorkflowAuthoringValidation } from "./workflow/authoring-validation";
import { workflowAuthoringScriptReferences } from "./workflow/authoring-script-access";
import { createWorkflowAuthoringProjectAccess } from "./workflow/authoring-project-access";
import { createWorkflowPrimitivesCoordinator } from "./workflow/primitives-coordinator";
import { createWorkflowPrimitiveDeploymentActions } from "./workflow/primitive-deployment-actions";
import { createWorkflowPreparation } from "./workflow/preparation";
import { createWorkflowAuthoringPreparation } from "./workflow/authoring-preparation";
import { createPreparedWorkflowActivation } from "./workflow/activation";
import { createWorkflowScriptCredentialResolver } from "./workflow/script-credential-resolver";
import { createSelectedWorkflowAuthoringActions } from "./workflow/selected-authoring";
import { createWorkflowStore } from "./workflow/store";
import {
  createGenericWebhookTriggerService,
  prepareGenericWebhookWorkflowInputs,
  validateGenericWebhookWorkflowInputCompatibility,
} from "./workflow/generic-webhook-trigger-v3";
import {
  createGenericWebhookTriggerV3Poller,
  type GenericWebhookTriggerV3Poller,
} from "./workflow/generic-webhook-trigger-v3-poller";
import { createWorkflowHeraldManagementService } from "./workflow/herald-management";
import { preflightStandaloneWorkflowDraft } from "./workflow/preflight";
import { createDaemonHostActions } from "./hosts/daemon-host-actions";
import { createFleetAccess, isFleetRemoteHost } from "./hosts/fleet-access";
import { bridgeRemoteEventStream as bridgeRemoteHostEventStream } from "./hosts/remote-event-stream-bridge";
import { testHostAddress } from "./hosts/remote-discovery";
import { testSshConnection } from "./hosts/ssh-transport";
import { createDaemonLibraryActions } from "./library/daemon-library-actions";
import { createDaemonProjectActions } from "./projects/daemon-project-actions";
import { canonicalRepositoryIdentity } from "./projects/repository-identity";
import { createOctokitPullRequestClient } from "./pull-requests/github-client";
import { createPullRequestService } from "./pull-requests/service";
import { now, stableId } from "./system/ids";
import { terminalBackendKind, type LiveTerminalBackend } from "./terminal/backends";
import { closeTerminalClients } from "./terminal/client-connections";
import { findCodexSessionId as findCodexSessionIdFromFiles } from "./terminal/codex-session-discovery";
import { createClaudeTranscriptIngestor } from "./terminal/claude-transcript-ingestion";
import { createClaudeRuntimeFiles as createClaudeRuntimeFilesInDirectory } from "./terminal/claude-runtime-files";
import { createClaudeHookEventIngestor } from "./terminal/claude-hook-events";
import { createPersistentJsonlCursorStore } from "./terminal/jsonl-cursor-store";
import { createCodexRolloutIngestor } from "./terminal/codex-rollout-ingestion";
import { ingestKnownClaudeRuntimeFiles as ingestKnownClaudeRuntimeFilesInDirectory } from "./terminal/claude-runtime-file-ingestion";
import {
  needsClaudeTranscriptStatusReconciliation,
  pendingClaudeTaskFactIds,
} from "./terminal/claude-status-reconciliation";
import {
  findClaudeHookSessionId as findClaudeHookSessionIdInRuntime,
  findClaudeResumeId as findClaudeResumeIdFromEvents,
} from "./terminal/claude-session-discovery";
import {
  createPtyTerminalRegistration,
  detectClaudeAuthenticationState,
  type ClaudeAuthenticationState,
} from "./terminal/pty-terminal-registration";
import { createLiveTerminalRecovery } from "./terminal/live-terminal-recovery";
import { createTerminalAttachmentRecovery } from "./terminal/attachment-recovery";
import { terminateIncompatibleRmuxServer } from "./terminal/rmux-session-discovery";
import { configureTerminalWebSocketUpgrade } from "./terminal/websocket-upgrade";
import { createSnapshotActions, SNAPSHOT_EVENT_CAP_PER_SESSION } from "./snapshot/actions";
import { createContentStore } from "./external-data/content-store";
import { createExternalDataActions } from "./external-data/actions";
import { createContextMaterializations } from "./external-data/materializations";
import { createContextDistribution } from "./external-data/distribution";
import { createCaptureStore } from "./external-data/capture-store";
import { createPostgresConnector } from "./external-data/postgresql";
import { createNotionConnector } from "./external-data/notion";
import { createTelemetryConnectors } from "./external-data/telemetry";
import { createBetterStackUptimeConnector } from "./external-data/better-stack-uptime";
import { createSourceSearch } from "./external-data/search";
import { createExternalDataOperations } from "./external-data/operations";
import { createExternalSessionContext } from "./external-data/session-context";
import { createConnectorHostDistribution } from "./external-data/connector-hosts";
import { createLocalFileConnector } from "./external-data/files";
import { createLinearConnector } from "./external-data/linear";
import { createExternalDataAudit } from "./external-data/audit";
import { createExternalDataRetention } from "./external-data/retention";
import { createExternalDataStats } from "./external-data/stats";
import { createDerivativeService } from "./external-data/derivatives/service";
import { createCoreDerivativeProcessors } from "./external-data/derivatives/processors";
import { coreDerivativeProcessorConfigurations } from "./external-data/derivatives/configuration";
import { createDefaultDerivativeScheduler } from "./external-data/derivatives/default-scheduler";
import { createFileImportService } from "./external-data/file-import/service";
import { createBlobGarbageCollector } from "./external-data/lifecycle/gc";
import { createSourceOrigins } from "./external-data/lifecycle/origins";
import { createSourceLifecycle } from "./external-data/lifecycle/sources";
import { createSourceRevisionContentViews } from "./external-data/source-revision-content";
import { createStoragePressureController } from "./external-data/storage-pressure";
import { createIntegrationCatalog } from "./integrations/catalog";
import { githubWebhookCollectionUrl } from "./integrations/github-verification";
import { createIntegrationAuthorizations } from "./integrations/authorizations";
import { createIntegrationBindingReuse } from "./integrations/binding-reuse";
import { createManagedCredentialBroker } from "./integrations/managed-credential-broker";
import { InfisicalHostRuntime } from "./secrets/infisical-host-runtime";
import { createSecretAccessActions } from "./secrets/secret-access-actions";
import { createProjectEnvironmentActions } from "./secrets/project-environment-actions";
import { createFleetSecretEndpoint } from "./secrets/fleet-secret-endpoint";
import { createCredentialBackendProfiles } from "./integrations/credential-backend-profiles";
import { createIntegrationFulfillment } from "./integrations/fulfillment";
import { createIntegrationOAuth } from "./integrations/oauth";
import { createIntegrationAttention } from "./integrations/attention";
import { createFleetIntegrations } from "./integrations/fleet";
import { createIntegrationRouteVerification } from "./integrations/route-verification";
import { createContextCapabilityGrants } from "./integrations/capability-grants";
import {
  createAgentSourceOrchestration,
  type AgentSourceAuthorizedRoute,
} from "./integrations/agent-source-orchestration";
import { createAgentSessionOrchestrationCapabilities } from "./sessions/agent-session-orchestration-capabilities";
import { inspectManagedPsql } from "./integrations/managed-cli";
import {
  executeManagedCliInstallation,
  proposeManagedCliInstallation,
} from "./integrations/managed-cli-installation";
import { createManagedCliInstallations } from "./integrations/managed-cli-installations";
import {
  inspectIntegrationMcpBridge,
  verifyIntegrationMcpEndpoint,
} from "./integrations/mcp-bridge";
import { integrationMcpToolNames } from "./integrations/integration-mcp-server";
import { createHumanControl } from "./auth/human-control";
import { createContextWorkActions, hashCanonical } from "./work/actions";
import { createAgentOutputCapture } from "./work/agent-output-capture";
import { createWorkOutputPromotion } from "./work/output-promotion";
import {
  appendSessionWorkspaceCopy,
  HOST_OFFLINE_MS,
  RUNTIME_ADAPTERS,
  defaultInstanceIdForDriver,
  isValidTransportForKind,
  sessionPlacement,
  validateWorkflowJsonValue,
  type BootstrapResponse,
  type EventLevel,
  type FilesystemContextRecord,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type FollowUpRequest,
  type HostRecord,
  type NormalizedEventRecord,
  type NormalizedEventType,
  type ProviderInstanceRecord,
  type ProviderRuntime,
  type ProviderTransport,
  type RespondToApprovalRequest,
  type RespondToUserInputRequest,
  type RuntimeAdapter,
  type RuntimeEventFilter,
  type SessionReviewResponse,
  type SessionPullRequestsResponse,
  type SessionRecord,
  type SessionPage,
  type SessionPageQuery,
  type SessionStatus,
  type SessionUsagePage,
  type SessionUsagePageQuery,
  type SessionUsageQuery,
  type SessionUsageRecord,
  type SnapshotResponse,
  type RuntimeEvent,
  type SseDelta,
  type StartSessionRequest,
  type UpdateSessionLibraryOverlayRequest,
  type SessionAllocationRequest,
  type SessionAllocationResponse,
  type StartSessionRelocationRequest,
  type StartSessionResponse,
  type TerminalInputRequest,
  type UsageSummaryResponse,
} from "@agent-canvas/shared";

const runtimeEventDeltaActions: Parameters<typeof publishRuntimeEventDeltas>[1] = {
  emit: (delta) => eventBus.emit("delta", delta),
  decorateSession: (session) => sessionReadModel.decorateSession(session),
  onStatusChanged: (sessionId, status) => applySessionStatusFollowUps(sessionId, status),
};

type DaemonDatabaseStatement = {
  get<T = Record<string, never>>(...params: unknown[]): T;
  all<T = Record<string, never>>(...params: unknown[]): T[];
  run(...params: unknown[]): { changes: number };
};

type DaemonDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): DaemonDatabaseStatement;
  readonly inTransaction: boolean;
  close(): void;
};

function isSupportedProviderInstance(instance: ProviderInstanceRecord): boolean {
  return isValidTransportForKind(instance.kind, instance.transport);
}

// Compiled provider history helpers run in a private environment. Do not open
// the daemon database, start recovery, or bind a listener in this subprocess.
if (process.argv[2] === "__automation-precheck") await automationPrecheckChild();
if (process.argv[2] === "__claude-history") {
  try {
    await runClaudeHistoryWorker(process.argv.slice(3));
    process.exit(0);
  } catch (error) {
    process.stderr.write(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

const runtimeObservationStartupAt = new Date().toISOString();
ensureDaemonDirectories();

// Off by setting the threshold to 0. Shared by every connection this process
// opens, so a slow statement is reported the same way whichever thread ran it.
const bootSlowStatementThresholdMs = Number(
  process.env.AGENT_CANVAS_SLOW_SQL_MS ?? SLOW_STATEMENT_DEFAULT_THRESHOLD_MS,
);
const slowStatementLoggingEnabled =
  Number.isFinite(bootSlowStatementThresholdMs) && bootSlowStatementThresholdMs > 0;

// Measured from here so boot-time blocking is counted too: every terminal
// WebSocket is served from this thread, so a stall here is the input lag a user
// feels. Query timings are a proxy for it; this is the quantity itself.
startEventLoopStallLog();

// Exactly one connection migrates, and it does so before any other exists.
// Blocking here lags nobody: the server has not started listening, so there is
// no terminal to stall and no request to delay. Every connection opened after
// this one asserts the schema instead of migrating, which is what makes "who
// migrates" a settled question rather than a race.
{
  const boot = openDaemonConnection(dbPath);
  if (slowStatementLoggingEnabled) {
    installSlowStatementLog(boot, { thresholdMs: bootSlowStatementThresholdMs });
  }
  initializeDaemonDatabase(boot);
  const identityRepair = repairClaudePlaceholderIdentities(boot);
  if (identityRepair.repaired.length || identityRepair.unrepaired.length)
    console.info("Claude native identity repair", identityRepair);
  for (const privateDatabasePath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (existsSync(privateDatabasePath)) chmodSync(privateDatabasePath, 0o600);
  }
  boot.close();
}

// The runtime connection, still used by every caller. It is retired once they
// all reach the database through the worker instead; until then both it and the
// worker's connection are open on the same WAL file, which is why both must set
// busy_timeout — see `openDaemonConnection`, which is the only way either of
// them is allowed to be opened.
const db = openDaemonConnection(dbPath) as DaemonDatabase;
const automationStore = createAutomationStore(db);
let automationExecution: ReturnType<typeof createAutomationExecution> | undefined;
let automationService: AutomationService | undefined;
if (slowStatementLoggingEnabled) {
  installSlowStatementLog(db, { thresholdMs: bootSlowStatementThresholdMs });
}
const eventBus = new EventEmitter();
const workspaceMutationFence = createWorkspaceMutationFence();

// Migrations and permissions already ran on the boot-scope connection above.
// This connection is the runtime one, and is retired once every caller reaches
// the database through the worker instead.
const runtimeBenchmark = createRuntimeEventBenchmark(
  process.env.AGENT_CANVAS_RUNTIME_BENCHMARK_DIR,
);
const daemonDatabase = createWorkerDbClient({
  databasePath: dbPath,
  expectedMigrationId: latestMigrationId(),
  slowStatementThresholdMs: bootSlowStatementThresholdMs,
  ...(runtimeBenchmark ? { onTiming: runtimeBenchmark.onTiming } : {}),
});
const historyReader = createWorkerDbClient({
  databasePath: dbPath,
  expectedMigrationId: latestMigrationId(),
  readonly: true,
  slowStatementThresholdMs: bootSlowStatementThresholdMs,
});
const retainedEvents = (sessionId: string, limit = 2000) =>
  historyReader.client.call("read_retained_runtime_events", { sessionId, limit });

const hostId =
  process.env.AGENT_CANVAS_HOST_ID ??
  stableId(`host:${os.hostname()}:${os.platform()}:${os.arch()}`);
const canvasId = "local-phase-1";

// Seed one default provider instance per RuntimeAdapter kind (id == kind slug,
// per `defaultInstanceIdForDriver`). Idempotent: `ensureProviderInstance` only
// inserts when absent, so existing (possibly user-edited) instances survive.
function defaultTransportForKind(kind: RuntimeAdapter): ProviderTransport {
  const preset = NATIVE_DRIVER_PRESETS[kind];
  if (preset) return preset.transport;
  switch (kind) {
    case "claude-code":
      return "claude-pty";
    case "codex-cli":
      return "codex-pty";
    default:
      throw new Error(`No default transport for ${kind}`);
  }
}

// Exhaustiveness guard for the per-transport provider registry below: a new
// ProviderTransport member fails the compile until it is given a provider.
function assertNeverTransport(transport: never): never {
  throw new Error(`Unhandled provider transport: ${String(transport)}`);
}
for (const kind of RUNTIME_ADAPTERS) {
  const seededAt = now();
  ensureProviderInstance(db, {
    id: defaultInstanceIdForDriver(kind),
    kind,
    hostId,
    label: `${kind} (default)`,
    transport: defaultTransportForKind(kind),
    config: NATIVE_DRIVER_PRESETS[kind]?.config ?? {},
    enabled: kind === "claude-code" || kind === "codex-cli",
    createdAt: seededAt,
    updatedAt: seededAt,
  });
}
// Seed the structured-transport instances too, so `provider_instances` is the
// single source of truth for the whole registry (the loop above only covers the
// PTY profiles). Structured harnesses are the defaults for new sessions
// by setting `StartSessionRequest.providerInstanceId`; the registry built below
// constructs a real provider for each from these rows.
for (const structured of [
  {
    // First-party structured Claude via @anthropic-ai/claude-agent-sdk. Seeded as
    // a SEPARATE instance (NOT the claude-code default row) so existing unbound
    // sessions keep routing to claude-pty; new sessions opt in via the picker /
    // the SDK-first compose default.
    id: "claude-sdk",
    kind: "claude-code" as RuntimeAdapter,
    label: "Claude (SDK)",
    transport: "claude-sdk" as ProviderTransport,
    config: {} as Record<string, unknown>,
  },
  {
    id: "codex-app-server",
    kind: "codex-cli" as RuntimeAdapter,
    label: "Codex (app-server)",
    transport: "codex-app-server" as ProviderTransport,
    config: {} as Record<string, unknown>,
  },
]) {
  const seededAt = now();
  ensureProviderInstance(db, {
    ...structured,
    hostId,
    enabled: true,
    createdAt: seededAt,
    updatedAt: seededAt,
  });
}
const liveTerminalSessions = new Map<string, LiveTerminalBackend>();
const codexRuntimes = new CodexRuntimeService({
  db,
  hostId,
  directory: join(dataDir, "provider-runtimes", "codex"),
  explicitPaths: () =>
    listProviderInstances(db)
      .filter((instance) => instance.kind === "codex-cli")
      .flatMap((instance) =>
        [instance.config.command, instance.config.binPath].filter(
          (path): path is string => typeof path === "string",
        ),
      ),
  authEnvironment: () => ({ ...process.env }),
  available: () => {
    void refreshCapabilities().catch(() => {});
  },
  refreshSessions: () => refreshCodexRuntimeSessions(),
});
await codexRuntimes.start(false);
const claudeAuthenticationRequiredSessions = new Set<string>();
const claudeAuthenticationRecoverySessions = new Set<string>();
const unrecoverableTerminalSessions = new Set<string>();
const claudeHookOffsets = createPersistentJsonlCursorStore(
  db,
  daemonDatabase.client,
  "claude-hooks",
  now,
);
const claudeHookSeen = new Map<string, Set<string>>();
const claudeTranscriptSeen = new Map<string, Set<string>>();
const claudeTranscriptOffsets = createPersistentJsonlCursorStore(
  db,
  daemonDatabase.client,
  "claude-transcripts",
  now,
);
const localMcpRestartNeeded = new Set<string>();
const codexRolloutOffsets = createPersistentJsonlCursorStore(
  db,
  daemonDatabase.client,
  "codex-rollouts",
  now,
);
const hostActions = createDaemonHostActions({
  db,
  hostId,
  dataDir,
  bindHost,
  port,
  offlineMs: HOST_OFFLINE_MS,
  emitHostStatus: (host) =>
    eventBus.emit("delta", { kind: "host_status", host } satisfies SseDelta),
  now,
  restartSelf: () => {
    const timer = setTimeout(() => process.kill(process.pid, "SIGTERM"), 250);
    timer.unref();
  },
});
const {
  getTrustRecord,
  assertHostWritable,
  assertLocalWritable,
  assertRuntimeAllowed,
  assertTerminalAllowed,
  assertPathApprovedForHost,
  assertLocalPathApproved,
  localApprovedRoots,
  upsertHost,
  getHost,
  listHosts,
  fetchSignedJson,
  signedRequestHeaders,
  createPairingToken,
  identityResponse,
  completePairing,
  pairWithHost,
  persistHost,
  registerHost,
  retryHost,
  updateHost,
  bootstrapHost,
  updateHostDaemon,
  restartLocalDaemon,
  restartHostDaemon,
  removeHost,
  heartbeatSelf,
  heartbeatRemotes,
} = hostActions;
const { pairedRemoteHosts, markHostFetchFailed } = createFleetAccess({
  localHostId: hostId,
  listHosts,
  getTrustRecord,
  persistHost,
});

// Exactly one durable workflow store per daemon process, over the same SQLite
// connection as everything else, so a workflow transaction and a session write
// can never interleave across two handles. Built-in procedure definitions are
// published before the server can accept a request; registration is idempotent
// and raises a conflict rather than silently rebinding a run's definition.
const workflowStore = createWorkflowStore({
  db,
  now,
  controlRuntimeSupported: true,
  branchJoinRuntimeSupported: true,
  readControlCatalog: readWorkflowControlCatalog,
});
const workflowAgentRuntimeRef: { current?: WorkflowAgentRuntime } = {};
const githubWorkflowBindingResolverRef: {
  current?: (integrationId: string) => Promise<GitHubWorkflowTriggerBinding>;
} = {};
const resolveGitHubWorkflowBinding = (integrationId: string) => {
  if (!githubWorkflowBindingResolverRef.current) {
    throw new Error("GitHub workflow authorization is not ready.");
  }
  return githubWorkflowBindingResolverRef.current(integrationId);
};
const githubReviewSnapshotPort = createGitHubReviewSnapshotPort({
  resolveBinding: resolveGitHubWorkflowBinding,
  now,
});
const workflowRepositoryActionContext: RepositoryActionContextPort = {
  resolve: async ({ contextId, contextRevisionId }) => {
    const context = listContexts().find(
      (candidate) => candidate.id === contextId && candidate.hostId === hostId,
    );
    if (!context?.repo?.remote) {
      throw new Error(`Local repository context ${contextId} is unavailable.`);
    }
    assertLocalPathApproved(context.path, "Resolve workflow action repository");
    const workspace = await readWorkspaceProbe(context.path);
    if (workspace.checkout.kind !== "git") {
      throw new Error(`Workflow action context ${contextId} is not a Git checkout.`);
    }
    if (contextRevisionId && workspace.checkout.headSha !== contextRevisionId) {
      throw new Error(`Workflow action context ${contextId} is not at ${contextRevisionId}.`);
    }
    return {
      hostId,
      contextId,
      ...((contextRevisionId ?? workspace.checkout.headSha)
        ? { contextRevisionId: contextRevisionId ?? workspace.checkout.headSha }
        : {}),
      rootPath: context.path,
      repositoryIdentity: canonicalRepositoryIdentity(context.repo.remote),
      headSha: workspace.checkout.headSha,
      clean: workspace.dirtyPaths.length === 0,
    };
  },
  hasCommit: async (context, sha) => {
    const child = Bun.spawn(
      [
        commandPath("git") || "/usr/bin/git",
        "-C",
        context.rootPath,
        "cat-file",
        "-e",
        `${sha}^{commit}`,
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );
    return (await child.exited) === 0;
  },
};
const workflowExecutionStore = createWorkflowExecutionStore({ db, now, newId: randomUUID });
const workflowBrowserArtifactRoot = join(dataDir, "workflow-browser-artifacts");
mkdirSync(workflowBrowserArtifactRoot, { recursive: true, mode: 0o700 });
const workflowBrowserActionContexts = {
  resolve: async (input: { contextId: string; contextRevisionId?: string }) => {
    const context = listContexts().find(
      (candidate) => candidate.id === input.contextId && candidate.hostId === hostId,
    );
    if (!context) {
      throw new Error(`Local workflow browser context ${input.contextId} is unavailable.`);
    }
    assertLocalPathApproved(context.path, "Resolve workflow browser context");
    const workspace = await readWorkspaceProbe(context.path);
    if (workspace.checkout.kind !== "git" || !workspace.checkout.headSha) {
      throw new Error(`Workflow browser context ${input.contextId} has no immutable Git HEAD.`);
    }
    if (input.contextRevisionId && input.contextRevisionId !== workspace.checkout.headSha) {
      throw new Error(
        `Workflow browser context ${input.contextId} is not at ${input.contextRevisionId}.`,
      );
    }
    return {
      hostId,
      contextId: context.id,
      contextRevisionId: workspace.checkout.headSha,
      rootPath: context.path,
    };
  },
};
const workflowBrowserProduction = createBrowserProductionComponents({
  contexts: workflowBrowserActionContexts,
  artifacts: createLocalBrowserArtifactWriter(workflowBrowserArtifactRoot),
  configuration: browserProductionConfigurationFromEnvironment({
    environment: process.env,
    gitExecutablePath: commandPath("git") || "/usr/bin/git",
  }),
});
const workflowBrowserTargetCatalog = workflowBrowserProduction
  ? createBrowserTargetCatalog({
      contexts: workflowBrowserActionContexts,
      registry: workflowBrowserProduction.targetRegistry,
    })
  : undefined;
const workflowReviewActions = [
  ...createReviewActionRegistrations({
    repositories: workflowRepositoryActionContext,
    pullRequests: githubReviewSnapshotPort,
    verificationExecutablePath:
      process.env.AGENT_CANVAS_WORKFLOW_VERIFICATION_EXECUTABLE?.trim() ?? "",
    verificationContainerHost:
      process.env.AGENT_CANVAS_WORKFLOW_VERIFICATION_CONTAINER_ENGINE?.trim() ||
      process.env.AGENT_CANVAS_WORKFLOW_VERIFICATION_CONTAINER_SOCKET?.trim()
        ? {
            engineExecutablePath:
              process.env.AGENT_CANVAS_WORKFLOW_VERIFICATION_CONTAINER_ENGINE?.trim() ?? "",
            engineSocketPath:
              process.env.AGENT_CANVAS_WORKFLOW_VERIFICATION_CONTAINER_SOCKET?.trim() ?? "",
          }
        : undefined,
    now,
  }),
  ...(workflowBrowserProduction ? [workflowBrowserProduction.registration] : []),
  createBrowserReviewActionRegistration({
    repositories: workflowRepositoryActionContext,
    executions: workflowExecutionStore,
    artifacts: createLocalBrowserArtifactVerifier(workflowBrowserArtifactRoot, now),
  }),
];
const workflowExecutionProfiles = createWorkflowExecutionProfileStore({ db, now });
const workflowScheduler = createWorkflowScheduler({
  scriptRuntime: () => workflowScriptRuntime,
  scriptChecks: () => workflowScriptChecks,
  definitions: workflowStore,
  runs: workflowExecutionStore,
  outbox: workflowStore,
  actions: workflowReviewActions,
  resolveAgentExecution: async ({ request, step }) => {
    const selectedContextId =
      step.execution.context.kind === "filesystem_context"
        ? step.execution.context.contextId
        : request.execution.contextId;
    const context = listContexts().find((candidate) => candidate.id === selectedContextId);
    if (!context || context.hostId !== hostId) {
      throw new Error(`Local workflow context ${selectedContextId} is unavailable.`);
    }
    assertLocalPathApproved(context.path, "Resolve workflow agent execution");
    const {
      profile: selectedProfile,
      provider,
      providerConfigDigest,
      runtimeAdapter,
      runtimeMode,
    } = resolveWorkflowExecutionProfile({
      reference: step.execution.profile,
      profileId: step.execution.profileId,
      execution: request.execution,
      profiles: workflowExecutionProfiles,
      getProviderInstance: (id) => getProviderInstance(db, id),
    });
    if (step.execution.authority.mode === "external_write") {
      throw new Error(
        `Agent step ${step.id} requests external-write authority, which is not yet enforceable.`,
      );
    }
    const workspace = await readWorkspaceProbe(context.path);
    const probedRevision =
      workspace.checkout.kind === "git" ? workspace.checkout.headSha : undefined;
    const declaredRevision =
      step.execution.context.kind === "filesystem_context"
        ? step.execution.context.revisionId
        : request.execution.contextRevisionId;
    if (declaredRevision && probedRevision && declaredRevision !== probedRevision) {
      throw new Error(`Workflow context ${context.id} is not at revision ${declaredRevision}.`);
    }
    const capabilities = resolveWorkflowCapabilities({
      references: step.execution.capabilityReferences,
      authority: step.execution.authority,
      providerTransport: provider.transport,
      runtimeMode,
    });
    const assets = resolveWorkflowAssets({
      db,
      dataDir,
      hostId,
      skills: step.execution.skillReferences,
      mcps: step.execution.mcpReferences,
    });
    return {
      hostId,
      contextId: context.id,
      runtimeAdapter,
      providerInstanceId: provider.id,
      providerTransport: provider.transport,
      providerConfigDigest,
      runtimeMode,
      profileId: step.execution.profileId,
      ...(selectedProfile
        ? {
            profile: { id: selectedProfile.id, version: selectedProfile.version },
            profileDigest: selectedProfile.digest,
            model: selectedProfile.model,
          }
        : {}),
      capabilityReferences: step.execution.capabilityReferences,
      ...(capabilities.length ? { capabilities } : {}),
      skillReferences: step.execution.skillReferences,
      mcpReferences: step.execution.mcpReferences,
      ...(assets.length ? { assets } : {}),
      authority: step.execution.authority,
      limits: step.execution.limits,
      ...((declaredRevision ?? probedRevision)
        ? { contextRevisionId: declaredRevision ?? probedRevision }
        : {}),
    };
  },
  dispatchAgent: (request) => {
    if (!workflowAgentRuntimeRef.current) {
      throw httpError(503, "Workflow agent runtime is not ready.");
    }
    return workflowAgentRuntimeRef.current.dispatchResolvedAgentEffect(request);
  },
  findAgentExecution: (effectId) =>
    workflowAgentRuntimeRef.current
      ?.listExecutions()
      .find((execution) => execution.effectId === effectId),
  cancelAgentExecution: (executionId, attemptFence) =>
    workflowAgentRuntimeRef.current?.cancelExecution(executionId, attemptFence),
  now,
  newId: randomUUID,
  ownerId: `workflow-execution-scheduler:${randomUUID()}`,
  onBackgroundError: (error) =>
    console.error("Workflow execution background reconciliation failed.", error),
});
const workflowInvocationStore = createWorkflowInvocationStore({
  db,
  now,
  newFence: randomUUID,
});
const workflowInvocationOrchestrator = createWorkflowInvocationOrchestrator({
  invocations: workflowInvocationStore,
  runs: workflowExecutionStore,
  scheduler: workflowScheduler,
  now,
  ownerId: `workflow-invocation:${randomUUID()}`,
});
const workflowControlProductionBridge = createWorkflowControlProductionBridge({
  db,
  runs: workflowExecutionStore,
  invocations: workflowInvocationStore,
  orchestrator: workflowInvocationOrchestrator,
  now,
});
const workflowControlRuntime = createWorkflowControlRuntimeLifecycle({
  bridge: workflowControlProductionBridge,
  runs: workflowExecutionStore,
  onBackgroundError: (error) => console.error("Workflow control reconciliation failed.", error),
});
function readWorkflowControlCatalog() {
  const eventContracts = [
    GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT,
    GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT_V2,
  ];
  return {
    eventContracts,
    integrations: listGitHubExternalEventCatalogCandidates({
      hostId,
      now,
      listDefinitions: integrationCatalog.listDefinitions,
      listInstances: integrationCatalog.listInstances,
      listBindings: integrationFulfillment.listBindings,
      listContexts,
      eventContracts,
    }).map((candidate) => candidate.snapshot),
  };
}
const workflowInvocationRootLauncher = createWorkflowInvocationRootLauncher({
  definitions: workflowStore,
  scheduler: workflowScheduler,
  orchestrator: workflowInvocationOrchestrator,
  controlCatalog: { read: readWorkflowControlCatalog },
  newId: randomUUID,
});
const workflowInvocationExecutionController = createWorkflowInvocationExecutionController({
  definitions: workflowStore,
  runs: workflowExecutionStore,
  invocations: workflowInvocationStore,
  launcher: workflowInvocationRootLauncher,
  orchestrator: workflowInvocationOrchestrator,
  controls: workflowControlRuntime,
});
const localBackupActions = createBackupActions({
  db,
  dataDir,
  localHostId: hostId,
  daemonVersion,
  now,
  assertLocalWritable,
});
const backupActions = createFleetBackupActions({
  localHostId: hostId,
  localBackupActions,
  listHosts,
  pairedRemoteHosts,
  fetchSignedJson,
  assertHostWritable,
  now,
});
const scheduledBackupService = createScheduledBackupService({
  dataDir,
  backupActions,
  assertDestinationAllowed: (path) => assertLocalPathApproved(path, "Scheduled backup destination"),
  now,
});
const secretActions = createDaemonSecretActions({
  hostId,
  refreshProjectSet: () => refreshProjects(refreshContexts()),
  readProjectSet: () => readProjects(),
  assertLocalWritable,
  assertLocalPathApproved,
  pairedRemoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
});
const { localSecretsSnapshot, fleetSecrets, ignoreSecretSource } = secretActions;
const projectActions = createDaemonProjectActions({
  db,
  hostId,
  allowedRoots: localApprovedRoots,
  repoRoot,
  pairedRemoteHosts,
  markHostFetchFailed,
  listHosts,
  assertHostWritable,
  assertPathApprovedForHost,
  assertLocalWritable,
  assertLocalPathApproved,
  fetchSignedJson,
  now,
});
const {
  inferContext,
  persistContext,
  refreshContexts,
  listContexts,
  fleetContexts,
  refreshProjects,
  readProjects,
  persistProject,
  fleetProjects,
  defaultDeploymentPath,
  createDeployment,
  addProject,
  setupDeployment,
  localProjectDeployments,
} = projectActions;
const workflowActions = createWorkflowActions({
  store: workflowStore,
  assertLocalWritable,
  now,
  activatePreparedWorkflow: (request) => activatePreparedWorkflow(request),
  preflightWorkflow: (draft) =>
    draft.executable.documentSchemaVersion === 5
      ? workflowAuthoringValidation.validate(draft.workflowId, draft.executable, draft.layout)
          .issues
      : preflightStandaloneWorkflowDraft({
          draft,
          hostId,
          providerInstances: listProviderInstances(db),
          executionProfiles: workflowExecutionProfiles,
          installedActionCapabilities: workflowReviewActions.map((action) => action.definition),
          contexts: listContexts(),
        }),
  publicationValidation: (draft, handlerId) =>
    workflowAuthoringValidation.validateHandler(
      draft.workflowId,
      draft.executable,
      draft.layout,
      handlerId,
    ).issues,
  runtimeEnabled: (workflow) => {
    const version = workflow.activeVersion
      ? workflowStore.getWorkflowVersion(workflow.id, workflow.activeVersion)
      : undefined;
    const document = version?.executable ?? workflowStore.getWorkflowDraft(workflow.id)?.executable;
    if (
      document?.documentSchemaVersion !== 5 ||
      !document.steps.some((step) => step.kind === "event_loop")
    )
      return undefined;
    return Boolean(
      version &&
      db
        .prepare(
          "SELECT 1 FROM workflow_primitive_definitions WHERE workflow_id=? AND version=? AND active=1",
        )
        .get(workflow.id, version.version) &&
      workflowPrimitivesCoordinator
        .listDeployments(workflow.id)
        .some(
          (deployment) =>
            deployment.enabled &&
            deployment.version === version.version &&
            deployment.digest === version.digest,
        ) &&
      workflowPreparation.receptionEnabled(document),
    );
  },
  authoringValidation: (draft) => {
    const { issues, readiness } = workflowAuthoringValidation.validate(
      draft.workflowId,
      draft.executable,
      draft.layout,
    );
    return { issues, readiness };
  },
  onDraftChanged: (draft) => {
    void workflowAuthoringValidation
      .runChecks(draft.workflowId, draft.executable, draft.layout)
      .catch((error) => console.error("Workflow checks require attention", error));
  },
  scriptCheckCommand: async (draft, command) => {
    if (command.operation === "run")
      await workflowAuthoringValidation.runChecks(draft.workflowId, draft.executable, draft.layout);
    else if (command.operation === "retry")
      await workflowScriptChecks.retry(draft.workflowId, command.checkId);
    else workflowScriptChecks.cancel(draft.workflowId, command.checkId);
  },
});
const workflowAuthoringProposals = createWorkflowAuthoringProposalStore(
  db,
  workflowStore,
  now,
  assertLocalWritable,
  {
    read: (id, executable, layout) => {
      const { issues, readiness } = workflowAuthoringValidation.validate(id, executable, layout);
      return { issues, readiness };
    },
    changed: (id, executable, layout) => {
      void workflowAuthoringValidation
        .runChecks(id, executable, layout)
        .catch((error) => console.error("Workflow checks require attention", error));
    },
  },
);
workflowActions.registerProcedures();
const workflowImprovementStore = createWorkflowImprovementStore({
  db,
  now,
  newId: (prefix) => `${prefix}-${randomUUID()}`,
});
const workflowImprovementSourceAccess = createWorkflowImprovementSourceAccess({ db });
const workflowExtractionSourceAccess = createWorkflowSourceAccess({ db });
const workflowImprovementActions = createWorkflowImprovementActions({
  store: workflowImprovementStore,
  workflowStore,
  authoring: workflowActions,
  assertLocalWritable,
  assertSourceAccess: workflowImprovementSourceAccess,
});
const workflowExtractionStore = createWorkflowExtractionStore({
  db,
  now,
  newId: (prefix) => `${prefix}-${randomUUID()}`,
});
const workflowExtractionActions = createWorkflowExtractionActions({
  store: workflowExtractionStore,
  assertLocalWritable,
  assertSourceAccess: workflowExtractionSourceAccess,
  resolveSources: (selections, actor) =>
    workflowImprovementStore.resolveUnboundSourceMaterial(selections, actor),
});
const workflowEvaluationService = createWorkflowEvaluationService({
  db,
  improvements: workflowImprovementStore,
  runs: workflowExecutionStore,
  scheduler: workflowScheduler,
  getContext: (contextId) => listContexts().find((context) => context.id === contextId),
  assertSourceAccess: workflowImprovementSourceAccess,
  now,
  newId: (prefix) => `${prefix}-${randomUUID()}`,
});
const workflowEvaluationActions = createWorkflowEvaluationActions({
  improvements: workflowImprovementStore,
  evaluations: workflowEvaluationService,
  assertLocalWritable,
});
const workflowEvaluationComparisonService = createWorkflowEvaluationComparisonService({
  db,
  improvements: workflowImprovementStore,
  runs: workflowExecutionStore,
  evaluations: workflowEvaluationService,
  getContext: (contextId) => listContexts().find((context) => context.id === contextId),
  assertSourceAccess: workflowImprovementSourceAccess,
  now,
  newId: (prefix) => `${prefix}-${randomUUID()}`,
});
const workflowEvaluationComparisonActions = createWorkflowEvaluationComparisonActions({
  improvements: workflowImprovementStore,
  comparisons: workflowEvaluationComparisonService,
  assertLocalWritable,
});
const workflowEvaluationContextRevisionActions = createWorkflowEvaluationContextRevisionActions({
  localHostId: hostId,
  listContexts,
  readWorkspaceProbe,
  assertLocalPathApproved,
});
const workflowImprovementOrchestration = {
  ...workflowImprovementActions,
  startEvaluation: workflowEvaluationActions.start,
  getEvaluation: workflowEvaluationActions.get,
  reconcileEvaluation: workflowEvaluationActions.reconcile,
};
const sessionContextSnapshotFor = (
  context: import("@agent-canvas/shared").FilesystemContextRecord,
) => {
  const { projects, deployments } = readProjects();
  return buildSessionContextSnapshot(context, projects, deployments);
};
const localContextCleanupActions = createContextCleanupActions({
  db,
  listContexts,
  listSessions,
  preserveSessionContext: (context) =>
    updateSessionContextSnapshotsForContext(db, context.id, sessionContextSnapshotFor(context)),
  markSessionContextRemoved: (context) => markSessionContextRemoved(db, context.id, now()),
  wtPath: commandPath("wt"),
});
const contextCleanupActions = createFleetContextCleanupActions({
  localHostId: hostId,
  listLocalContexts: listContexts,
  fleetContexts,
  listHosts,
  cleanupLocalContext: localContextCleanupActions.cleanupContext,
  fetchSignedJson,
});
const workspaceCleanupManager = createWorkspaceCleanupManager({
  db,
  now,
  resolveContext: async (contextId) =>
    listContexts().find((context) => context.id === contextId) ??
    (await fleetContexts()).records.find((context) => context.id === contextId),
  repositoryKeyForContext: (context) => {
    const baseContext = context.createdFromContextId
      ? listContexts().find((candidate) => candidate.id === context.createdFromContextId)
      : undefined;
    const repository =
      baseContext?.repo?.remote ??
      context.repo?.remote ??
      baseContext?.repo?.root ??
      context.repo?.root ??
      context.path;
    return `${context.hostId}:${canonicalRepositoryIdentity(repository)}`;
  },
  cleanupContext: (contextId, runtimeOptions) =>
    contextCleanupActions.cleanupContext(contextId, runtimeOptions),
  markWorkspaceCopyRemoved: async (sessionId, contextId, removedAt) => {
    await projectSessionWorkspaceCopyRemoval(sessionId, contextId, removedAt);
  },
  emitDelta: (delta) => eventBus.emit("delta", delta),
});
const sessionReadModel = createSessionReadModel({
  db,
  localHostId: hostId,
  liveTerminalSessions,
  terminalBackendKind,
  findClaudeHookSessionId,
  findClaudeResumeId,
  findCodexSessionId,
  pairedRemoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
  // Late-bound: providerService is constructed below (index.ts ~1089); this
  // closure is only invoked at request time, so the reference is live by then.
  getProviderBinding: (sessionId) => providerService.getBinding(sessionId),
  unrecoverableTerminalSessions,
});
const attentionActions = createDaemonAttentionActions({
  db,
  client: daemonDatabase.client,
  now,
  getSession,
  pairedRemoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
  emitDelta: (delta) => eventBus.emit("delta", delta),
});
const {
  listAttention,
  fleetAttention,
  createAttentionFromEventAsync,
  resolveSessionAttention,
  resolveAttention,
} = attentionActions;
function emitCanvasDelta(canvas: string) {
  eventBus.emit("delta", { kind: "canvas", canvasId: canvas } satisfies SseDelta);
}

const contentStore = createContentStore({
  db,
  rootDir: contentDir,
  locationId: hostId,
  now,
});
const workflowPrimitivesStore = createWorkflowPrimitivesStore({ db, now, newId: randomUUID });
const workflowScriptRuntime = createWorkflowScriptRuntime({
  db,
  blobs: contentStore,
  dataDir,
  now,
  resolveCredential: (reference) =>
    createWorkflowScriptCredentialResolver({ bindings: integrationFulfillment, hostId, now })(
      reference,
    ),
  assertAttemptActive: (execution) => assertWorkflowScriptAttemptActive(db, execution, now()),
  primitiveOperation: (execution, operation, request): Promise<unknown> =>
    workflowPrimitiveScriptAccess(execution, operation, request),
});
const workflowPrimitiveSchedules = createWorkflowPrimitiveScheduleWorker({
  store: workflowPrimitivesStore,
  scripts: workflowScriptRuntime,
  ownerId: hostId,
});
const workflowPrimitiveAgentAccess = createWorkflowPrimitiveAgentAccess({
  db,
  store: workflowPrimitivesStore,
  scripts: workflowScriptRuntime,
  blobs: contentStore,
  now,
});
const workflowPrimitiveScriptAccess = createWorkflowPrimitiveScriptAccess({
  db,
  store: workflowPrimitivesStore,
  scripts: workflowScriptRuntime,
  blobs: contentStore,
  now,
});
const workflowCheckRuntime = createWorkflowScriptRuntime({
  db,
  blobs: contentStore,
  dataDir,
  now,
  assertAttemptActive: (execution) => {
    const check = db
      .prepare("SELECT status FROM workflow_script_checks WHERE execution_id=? AND id=?")
      .get(execution.id, execution.attemptFence) as { status: string } | undefined;
    if (check?.status !== "running") throw new Error("The isolated check is no longer active.");
  },
});
for (const profile of WORKFLOW_BUILTIN_CHECK_PROFILES)
  workflowCheckRuntime.publishEnvironment(profile);
const workflowScriptChecks = createWorkflowScriptChecks({ db, scripts: workflowCheckRuntime, now });
const workflowAuthoringValidation = createWorkflowAuthoringValidation({
  db,
  workflows: workflowStore,
  scripts: workflowScriptRuntime,
  checks: workflowScriptChecks,
  dataDir,
  hostId,
  preparation: (scopeId, document) => workflowPreparation.checks(scopeId, document),
  blobPath: (digest) => contentStore.blobPath(digest),
  bindings: () => integrationFulfillment.listBindings(),
  preflight: (draft) =>
    preflightStandaloneWorkflowDraft({
      draft,
      hostId,
      providerInstances: listProviderInstances(db),
      executionProfiles: workflowExecutionProfiles,
      installedActionCapabilities: workflowReviewActions.map((action) => action.definition),
      contexts: listContexts(),
    }),
});
const workflowPrimitiveAuthoringAccess = createWorkflowPrimitiveAuthoringAccess(
  workflowScriptRuntime,
  {
    runtimes: () =>
      listProviderInstances(db)
        .filter((provider) => provider.enabled && provider.hostId === hostId)
        .map((provider) => ({
          id: provider.id,
          hostId,
          label: provider.label,
          kind: provider.kind,
          transport: provider.transport,
          contexts: listContexts()
            .filter((context) => context.hostId === hostId)
            .map((context) => ({ id: context.id, path: context.path, label: context.label })),
        })),
    prepare: (scopeId, operation, request) =>
      workflowAuthoringPreparation(scopeId, operation, request),
    handlers: () => workflowStore.listHandlerLibraryVersions(),
    versions: () =>
      workflowStore
        .listWorkflows()
        .flatMap((workflow) => workflowStore.listWorkflowVersions(workflow.id)),
    connections: () =>
      integrationFulfillment.listBindings().map((binding) => ({
        integrationId: binding.integrationInstanceId,
        bindingId: binding.id,
        hostId: binding.hostId,
        status: binding.state,
        expiresAt: binding.expiresAt,
        knownAuthorizationRequirements: binding.scopes,
        authorization: "unverified",
        setupPath: "/?view=sources&sourceTab=connections",
        webhookCollectionUrl: (() => {
          const instance = integrationCatalog.getInstance(binding.integrationInstanceId);
          return instance?.definitionId === "github"
            ? githubWebhookCollectionUrl(instance)
            : instance?.config.webhookCollectionUrl;
        })(),
      })),
    readableScripts: (proposalId) => {
      const proposal = workflowAuthoringProposals.get(proposalId);
      const ownerId = proposal.workflowId ?? proposal.savedWorkflowId;
      const draft = ownerId ? workflowStore.getWorkflowDraft(ownerId) : undefined;
      return [
        ...(draft ? workflowAuthoringScriptReferences(draft.executable) : []),
        ...workflowStore
          .listHandlerLibraryVersions()
          .flatMap((version) => workflowAuthoringScriptReferences(version.definition.document)),
      ];
    },
    runChecks: async (proposalId) => {
      const proposal = workflowAuthoringProposals.get(proposalId);
      if (!proposal.executable)
        throw new Error("Create a proposal with scripts and fixture checks first.");
      const { issues, readiness } = await workflowAuthoringValidation.runChecks(
        proposal.workflowId ?? `authored-${proposalId}`,
        proposal.executable,
        proposal.layout,
      );
      return { issues, readiness };
    },
    cancelCheck: (proposalId, checkId) => {
      const proposal = workflowAuthoringProposals.get(proposalId);
      return workflowScriptChecks.cancel(proposal.workflowId ?? `authored-${proposalId}`, checkId);
    },
    retryCheck: (proposalId, checkId) => {
      const proposal = workflowAuthoringProposals.get(proposalId);
      return workflowScriptChecks.retry(proposal.workflowId ?? `authored-${proposalId}`, checkId);
    },
    copyHandler: (proposalId, request) => {
      const proposal = workflowAuthoringProposals.get(proposalId);
      if (proposal.revision !== request.expectedRevision)
        throw httpError(409, "The proposal changed. Reload before copying its handler.");
      if (!proposal.executable) throw httpError(409, "Create a candidate first.");
      const step = proposal.executable.steps.find((step) => step.id === request.stepId);
      const target =
        step?.kind === "event_loop"
          ? step.handlers.find((handler) => handler.eventType === request.eventType)?.target
          : undefined;
      if (
        step?.kind !== "event_loop" ||
        !target ||
        !("kind" in target) ||
        target.kind !== "library"
      )
        throw httpError(409, "Select a current library handler to edit.");
      const local = workflowStore.copyLibraryHandler(
        proposal.workflowId ?? `authored-${proposalId}`,
        proposal.executable,
        target,
      );
      const updated = workflowAuthoringProposals.update(proposalId, {
        expectedRevision: request.expectedRevision,
        mutations: [
          { type: "upsert_local_handler", handler: local },
          {
            type: "replace_step_v5",
            stepId: step.id,
            step: {
              ...step,
              handlers: step.handlers.map((handler) =>
                canonicalWorkflowJson(handler.target) === canonicalWorkflowJson(target)
                  ? { ...handler, target: { kind: "local", id: local.id } }
                  : handler,
              ),
            },
          },
        ],
      });
      return { proposal: updated, reference: { kind: "local", id: local.id } };
    },
  },
);
const workflowPrimitivesCoordinator = createWorkflowPrimitivesCoordinator({
  db,
  store: workflowPrimitivesStore,
  runs: workflowExecutionStore,
  scheduler: workflowScheduler,
  ownerId: hostId,
  launcher: workflowInvocationRootLauncher,
  controls: workflowControlRuntime,
  blobs: contentStore,
  onError: (error) => console.error("Workflow primitive coordination requires attention", error),
});
const workflowPrimitiveDeployments = createWorkflowPrimitiveDeploymentActions({
  definitions: workflowStore,
  coordinator: workflowPrimitivesCoordinator,
  scripts: workflowScriptRuntime,
  assertWritable: assertLocalWritable,
  preflight: (version) =>
    preflightStandaloneWorkflowDraft({
      draft: {
        workflowId: version.workflowId,
        revision: version.sourceDraftRevision,
        layoutRevision: 0,
        executable: version.executable,
        layout: { steps: [], groups: [] },
        createdAt: version.activatedAt,
        updatedAt: version.activatedAt,
      },
      hostId,
      providerInstances: listProviderInstances(db),
      executionProfiles: workflowExecutionProfiles,
      installedActionCapabilities: workflowReviewActions.map((action) => action.definition),
      contexts: listContexts(),
    }),
});
const contentBearingBackup = createContentBearingBackup({
  db,
  contentStore,
  now,
  stagingRoot: join(dataDir, "backup-content-staging"),
  exportMetadata: localBackupActions.exportBackup,
  importMetadata: (bundle, mode, beforeCommit) =>
    localBackupActions.importBackupAtomically({ bundle, mode }, beforeCommit),
  replaceMetadata: (bundle, beforeCommit) =>
    localBackupActions.replacePortableState(bundle, beforeCommit),
});
const externalDataAudit = createExternalDataAudit({ db, hostId, now });
const derivativeService = createDerivativeService({
  db,
  client: daemonDatabase.client,
  buildAuditRow: externalDataAudit.buildRow,
  contentStore,
  stagingRoot: join(dataDir, "derivatives"),
  processors: createCoreDerivativeProcessors(),
  processorConfigurations: coreDerivativeProcessorConfigurations(process.env),
  now,
  recordAudit: externalDataAudit.record,
});
derivativeService.recoverInterrupted();
const sourceRevisionContent = createSourceRevisionContentViews(db);
const defaultDerivativeScheduler = createDefaultDerivativeScheduler({
  db,
  derivatives: derivativeService,
});
defaultDerivativeScheduler.reconcile();
const sourceOrigins = createSourceOrigins({
  db,
  contentStore,
  now,
  recordAudit: externalDataAudit.record,
  assertLocalWritable,
});
const sourceLifecycle = createSourceLifecycle({
  db,
  contentStore,
  now,
  recordAudit: externalDataAudit.record,
  assertLocalWritable,
  emitCanvasDelta,
});
const blobGarbageCollector = createBlobGarbageCollector({
  db,
  contentStore,
  now,
  recordAudit: externalDataAudit.record,
  quarantineRoot: join(dataDir, "content-quarantine"),
  assertLocalWritable,
});
void blobGarbageCollector.reconcile().catch(() => {
  console.error("Content collection reconciliation failed.");
});
const externalDataRetention = createExternalDataRetention({
  db,
  contentStore,
  now,
  recordAudit: externalDataAudit.record,
});
const storagePressure = createStoragePressureController({
  db,
  client: daemonDatabase.client,
  contentStore,
  storagePath: dataDir,
  quarantineRoot: join(dataDir, "cache-pressure-quarantine"),
  locationId: hostId,
  now,
  recordAudit: externalDataAudit.record,
  assertLocalWritable,
});
const relieveStoragePressureIfNeeded = async () => {
  if (storagePressure.status().pressure) await storagePressure.relieve();
};
void storagePressure
  .reconcile()
  .then(relieveStoragePressureIfNeeded)
  .catch(() => {
    console.error("Storage-pressure reconciliation or relief failed.");
  });
const storagePressureTimer = setInterval(
  () =>
    void relieveStoragePressureIfNeeded().catch(() => {
      console.error("Automatic storage-pressure relief failed.");
    }),
  60_000,
);
storagePressureTimer.unref();
const externalDataStats = createExternalDataStats(db, {
  now,
  storagePath: dataDir,
  hostId,
});
const integrationCatalog = createIntegrationCatalog({
  db,
  hostId,
  now,
  assertLocalWritable,
  inspectManagedCli: inspectManagedPsql,
  proposeManagedCliInstallation,
  inspectMcpBridge: (command) =>
    inspectIntegrationMcpBridge(
      command,
      join(releaseDistDir, "agent-canvas-daemon"),
      daemonVersion,
    ),
});
const integrationAttention = createIntegrationAttention({
  hostId,
  catalog: integrationCatalog,
  attention: attentionActions,
  now,
});
const managedCliInstallations = createManagedCliInstallations({
  db,
  hostId,
  catalog: integrationCatalog,
  now,
  assertLocalWritable,
  execute: executeManagedCliInstallation,
});
const integrationAuthorizations = createIntegrationAuthorizations({
  db,
  catalog: integrationCatalog,
  now,
  assertLocalWritable,
  onRequestChanged: integrationAttention.persistRequest,
});
const integrationBindingReuse = createIntegrationBindingReuse({
  db,
  hostId,
  catalog: integrationCatalog,
  authorizations: integrationAuthorizations,
  now,
  assertLocalWritable,
  recordAudit: externalDataAudit.record,
});
const contextCapabilityGrants = createContextCapabilityGrants({
  db,
  hostId,
  catalog: integrationCatalog,
  now,
});
const agentSessionOrchestrationCapabilities = createAgentSessionOrchestrationCapabilities({
  db,
  client: daemonDatabase.client,
  hostId,
  now,
});
// `providerService` is a thunk here, not a direct value: this factory call runs
// before the `providerService` const (defined much further down) is
// initialized — mirrors the `providerService: () => providerService` late-bound
// pattern already used below for `createSessionLifecycleActions`.
const infisicalRuntime = new InfisicalHostRuntime();
const {
  resolveLocalLibraryOverlay,
  prepareLocalLibraryOverlay,
  prepareLocalForkLibraryOverlay,
  prepareAmendedLibraryOverlay,
} = createLibraryOverlayPreparation({
  secretRuntime: infisicalRuntime,
  db,
  dataDir,
  port,
  listProviderInstances,
  isSupportedProviderInstance,
  contextCapabilityGrants,
  agentSessionOrchestrationCapabilities,
  providerService: () => providerService,
});
const externalDataOperations = createExternalDataOperations({
  db,
  hostId,
  now,
  assertLocalWritable,
  recordAudit: externalDataAudit.record,
});
const credentialBroker = await createManagedCredentialBroker(infisicalRuntime);
const deploymentStore = new DeploymentStore(db, hostId);
const chatGptAccounts = new ChatGptAccountsService(deploymentStore, credentialBroker);
const deploymentService = new DeploymentService({
  store: deploymentStore,
  accounts: chatGptAccounts,
  port,
  dataDir,
  hosts: listHosts,
  sessions: listSessions,
  fleetSessions,
  stopSession,
  sessionLaunch: (id) => sessionLaunchManagerRef.current?.get(id),
  providerInstance: (id) => getProviderInstance(db, id),
  createPairingToken,
  identity: identityResponse,
  pair: pairWithHost,
  signedHeaders: signedRequestHeaders,
  projectDeployments: async () => (await fleetProjects()).deployments,
});
const credentialBackendProfiles = createCredentialBackendProfiles({
  db,
  hostId,
  runtime: infisicalRuntime,
  onConfigured: credentialBroker.refresh,
  now,
  assertLocalWritable,
  recordAudit: externalDataAudit.record,
});
await credentialBackendProfiles.restoreActiveProfiles();
const fleetSecretEndpoint = createFleetSecretEndpoint({
  hostId,
  runtime: infisicalRuntime,
  signReceipt: hostActions.signHostPayload,
  assertLocalWritable,
  onConfigured: async () => {
    await credentialBackendProfiles.restoreActiveProfiles();
    await credentialBroker.refresh();
  },
});
const secretAccess = createSecretAccessActions({
  hostId,
  runtime: infisicalRuntime,
  hosts: listHosts,
  assertLocalWritable,
  assertHostWritable,
  fetchSignedJson,
  localEndpoint: fleetSecretEndpoint,
});
const projectEnvironments = createProjectEnvironmentActions({
  hostId,
  runtime: infisicalRuntime,
  readProjectSet: () => readProjects(),
  assertLocalWritable,
  assertLocalPathApproved,
});
const humanControl = createHumanControl({
  db,
  hostId,
  catalog: integrationCatalog,
  authorizations: integrationAuthorizations,
  bindingReuse: integrationBindingReuse,
  installations: managedCliInstallations,
  credentialBackends: credentialBackendProfiles,
  secretAccess,
  projectEnvironments,
  writeGrants: externalDataOperations,
  now,
  allowedOrigins: humanControlOrigins,
});
secretAccess.setApprovalVerifier((origin, review, input) =>
  humanControl.verifyPresence(origin, {
    challengeId: input.challengeId,
    response: input.presenceResponse,
    action: "manage_secret_access",
    authorizationRequestId: review.id,
    actionDigest: input.actionDigest,
    payloadDigest: input.payloadDigest,
    payloadSalt: input.payloadSalt,
  }),
);
projectEnvironments.setApprovalVerifier((origin, review, input) =>
  humanControl.verifyPresence(origin, {
    challengeId: input.challengeId,
    response: input.presenceResponse,
    action: "publish_project_environment",
    authorizationRequestId: review.id,
    actionDigest: input.actionDigest,
    payloadDigest: input.payloadDigest,
    payloadSalt: input.payloadSalt,
  }),
);
credentialBackendProfiles.setApprovalVerifier((origin, requestId, input) =>
  humanControl
    .verifyPresence(origin, {
      challengeId: input.challengeId,
      response: input.presenceResponse,
      action: "configure_credential_backend",
      authorizationRequestId: requestId,
      actionDigest: input.actionDigest,
      payloadDigest: input.payloadDigest,
      payloadSalt: input.payloadSalt,
    })
    .then((approval) => {
      if (approval.action !== "configure_credential_backend") {
        throw new Error("Human-control approval action does not match credential backend setup.");
      }
      return { ...approval, action: "configure_credential_backend" as const };
    }),
);
credentialBackendProfiles.setRevocationApprovalVerifier((origin, profileId, input) =>
  humanControl
    .verifyPresence(origin, {
      challengeId: input.challengeId,
      response: input.presenceResponse,
      action: "revoke_credential_backend",
      authorizationRequestId: profileId,
      actionDigest: input.actionDigest,
      payloadDigest: input.payloadDigest,
      payloadSalt: input.payloadSalt,
    })
    .then((approval) => {
      if (approval.action !== "revoke_credential_backend") {
        throw new Error(
          "Human-control approval action does not match credential backend revocation.",
        );
      }
      return { ...approval, action: "revoke_credential_backend" as const };
    }),
);
managedCliInstallations.setApprovalVerifier((origin, requestId, input) =>
  humanControl
    .verifyPresence(origin, {
      challengeId: input.challengeId,
      response: input.presenceResponse,
      action: "install_software",
      authorizationRequestId: requestId,
      actionDigest: input.actionDigest,
      payloadDigest: input.payloadDigest,
      payloadSalt: input.payloadSalt,
    })
    .then((approval) => {
      if (approval.action !== "install_software") {
        throw new Error("Human-control approval action does not match software installation.");
      }
      return { ...approval, action: "install_software" as const };
    }),
);
externalDataOperations.setWriteGrantApprovalVerifier((origin, requestId, input) =>
  humanControl
    .verifyPresence(origin, {
      challengeId: input.challengeId,
      response: input.presenceResponse,
      action: "issue_write_grant",
      authorizationRequestId: requestId,
      actionDigest: input.actionDigest,
      payloadDigest: input.payloadDigest,
      payloadSalt: input.payloadSalt,
    })
    .then((approval) => {
      if (approval.action !== "issue_write_grant") {
        throw new Error(
          "Human-control approval action does not match provider write grant issuance.",
        );
      }
      return { ...approval, action: "issue_write_grant" as const };
    }),
);
const integrationFulfillment = createIntegrationFulfillment({
  db,
  hostId,
  catalog: integrationCatalog,
  authorizations: integrationAuthorizations,
  humanControl,
  broker: credentialBroker,
  now,
  assertLocalWritable,
  recordAudit: externalDataAudit.record,
  onBindingStateChanged: (binding) => {
    integrationAttention.persistBinding(binding);
    db.prepare(
      `UPDATE data_connections SET status = ?, updated_at = ?
       WHERE id = ? AND credential_binding_ref = ?`,
    ).run(
      binding.state === "active" ? "active" : binding.state === "revoked" ? "disabled" : "error",
      now(),
      binding.integrationInstanceId,
      `integration-binding:${binding.id}`,
    );
  },
});
const workflowExternalEventCatalog = createWorkflowExternalEventCatalogReadService({
  host: {
    hostId,
    label: getHost(hostId)?.name ?? os.hostname(),
    available: true,
  },
  now,
  listDefinitions: integrationCatalog.listDefinitions,
  listInstances: integrationCatalog.listInstances,
  listBindings: integrationFulfillment.listBindings,
  listContexts,
  contextAvailable: (context) => context.hostId === hostId && existsSync(context.path),
  eventContracts: [
    GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT,
    GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT_V2,
  ],
});
await integrationFulfillment.reconcileBrokerEntries();
githubWorkflowBindingResolverRef.current = createStoredGitHubWorkflowTriggerBindingResolver({
  db,
  hostId,
  now,
  readBindingSecret: (bindingId) => integrationFulfillment.readBindingSecret(bindingId),
});
integrationAuthorizations.listRequests().forEach(integrationAttention.persistRequest);
integrationFulfillment.listBindings().forEach(integrationAttention.persistBinding);
const integrationOAuth = createIntegrationOAuth({
  db,
  hostId,
  redirectUri: `http://127.0.0.1:${port}/api/integrations/oauth/callback`,
  catalog: integrationCatalog,
  authorizations: integrationAuthorizations,
  fulfillment: integrationFulfillment,
  humanControl,
  broker: credentialBroker,
  now,
});
await integrationOAuth.reconcile();
const sourceSearch = createSourceSearch({
  db,
  client: daemonDatabase.client,
  contentStore,
});
const fileImportService = createFileImportService({
  db,
  contentStore,
  stagingRoot: join(dataDir, "file-import-staging"),
  hostId,
  now,
  assertLocalWritable,
  recordAudit: externalDataAudit.record,
  emitCanvasDelta,
  indexRevision: sourceSearch.indexRevision,
  onSourceReady: async (event) => {
    const content = sourceRevisionContent.get(event.sourceRevisionId);
    if (content) {
      defaultDerivativeScheduler.enqueueRevision(
        event.sourceRevisionId,
        content.resources,
        event.correlationId,
      );
    }
  },
});
const externalDataActions = createExternalDataActions({
  db,
  contentStore,
  hostId,
  now,
  assertLocalWritable,
  assertLocalPathApproved,
  emitCanvasDelta,
  indexRevision: sourceSearch.indexRevision,
  recordAudit: externalDataAudit.record,
  resolveCredentialBinding: async (connection, bindingRef) => {
    const bindingId = bindingRef.slice("integration-binding:".length);
    const binding = integrationFulfillment.getBinding(bindingId);
    if (
      !binding ||
      binding.integrationInstanceId !== connection.id ||
      binding.hostId !== hostId ||
      binding.state !== "active"
    ) {
      return undefined;
    }
    const secret = await integrationFulfillment.readBindingSecret(binding.id);
    try {
      if (connection.kind === "postgresql") {
        return secret.password;
      }
      if (connection.kind === "better-stack") {
        return connection.config.accessMode === "uptime" ? secret.token : secret.password;
      }
      if (connection.kind === "notion" || connection.kind === "linear") {
        return secret.access_token ?? secret.token;
      }
      if (connection.kind === "posthog") return secret.api_key;
      return undefined;
    } finally {
      for (const key of Object.keys(secret)) secret[key] = "";
    }
  },
});
const externalCaptureStore = createCaptureStore({
  db,
  contentStore,
  now,
  emitCanvasDelta,
  indexRevision: sourceSearch.indexRevision,
  recordAudit: externalDataAudit.record,
});
const workOutputPromotion = createWorkOutputPromotion({
  externalDataActions,
  captureStore: externalCaptureStore,
  contentStore,
});
const localFileConnector = createLocalFileConnector({
  localHostId: hostId,
  getConnection: externalDataActions.getConnection,
  captureStore: externalCaptureStore,
  contentStore,
  assertLocalWritable,
  assertLocalPathApproved,
});
const postgresConnector = createPostgresConnector({
  getConnection: externalDataActions.getConnection,
  resolveCredential: externalDataActions.resolveConnectionCredential,
  captureStore: externalCaptureStore,
  localHostId: hostId,
  onManagedCliVersionDrift: (setupPlanId) =>
    void managedCliInstallations.recordVersionDriftForSetupPlan(setupPlanId),
});
const notionConnector = createNotionConnector({
  getConnection: externalDataActions.getConnection,
  resolveCredential: externalDataActions.resolveConnectionCredential,
  captureStore: externalCaptureStore,
  localHostId: hostId,
});
const linearConnector = createLinearConnector({
  getConnection: externalDataActions.getConnection,
  resolveCredential: externalDataActions.resolveConnectionCredential,
  captureStore: externalCaptureStore,
  localHostId: hostId,
});
const telemetryConnectors = createTelemetryConnectors({
  getConnection: externalDataActions.getConnection,
  resolveCredential: externalDataActions.resolveConnectionCredential,
  captureStore: externalCaptureStore,
  localHostId: hostId,
});
const betterStackUptimeConnector = createBetterStackUptimeConnector({
  getConnection: externalDataActions.getConnection,
  resolveCredential: externalDataActions.resolveConnectionCredential,
  captureStore: externalCaptureStore,
  localHostId: hostId,
});
const connectorHostDistribution = createConnectorHostDistribution({
  localHostId: hostId,
  actions: externalDataActions,
  captureStore: externalCaptureStore,
  contentStore,
  listHosts,
  assertHostWritable,
  fetchSignedJson,
  signedRequestHeaders,
  recordAudit: externalDataAudit.record,
});
const agentSourceOrchestration = createAgentSourceOrchestration({
  db,
  catalog: integrationCatalog,
  grants: contextCapabilityGrants,
  now,
  searchNotion: (request, route) =>
    connectorHostDistribution.discover("/api/data-sources/search-notion", request, () =>
      routeScopedNotionConnector(route).search(request),
    ),
  searchLinear: (request, route) =>
    connectorHostDistribution.discover("/api/data-sources/search-linear", request, () =>
      routeScopedLinearConnector(route).search(request),
    ),
  capturePostgres: (request, route) =>
    trackedAgentSourceCapture(
      request.connectionId,
      "agent-capture-postgres",
      "/api/data-sources/capture-postgres",
      request,
      (signal) => routeScopedPostgresCapture(request, route, signal),
    ),
  captureNotion: (request, route) =>
    trackedAgentSourceCapture(
      request.connectionId,
      "agent-capture-notion",
      "/api/data-sources/capture-notion",
      request,
      (signal) => routeScopedNotionConnector(route).capturePage(request, signal),
    ),
  captureLinear: (request, route) =>
    trackedAgentSourceCapture(
      request.connectionId,
      "agent-capture-linear",
      "/api/data-sources/capture-linear",
      request,
      (signal) => routeScopedLinearConnector(route).captureIssue(request, signal),
    ),
  capturePostHog: (request, route) =>
    trackedAgentSourceCapture(
      request.connectionId,
      "agent-capture-posthog",
      "/api/data-sources/capture-posthog",
      request,
      (signal) => routeScopedTelemetryConnectors(route).capturePostHog(request, signal),
    ),
  captureBetterStackLogs: (request, route) =>
    trackedAgentSourceCapture(
      request.connectionId,
      "agent-capture-better-stack-logs",
      "/api/data-sources/capture-better-stack",
      request,
      (signal) => routeScopedTelemetryConnectors(route).captureBetterStack(request, signal),
    ),
  captureLocalFile: (request, route) =>
    trackedAgentSourceCapture(
      request.connectionId,
      "agent-capture-local-file",
      "/api/data-sources/capture-file",
      request,
      (signal) => routeScopedLocalFileConnector(route).captureFile(request, signal),
    ),
  captureLocalDirectory: (request, route) =>
    trackedAgentSourceCapture(
      request.connectionId,
      "agent-capture-local-directory",
      "/api/data-sources/capture-directory",
      request,
      (signal) => routeScopedLocalFileConnector(route).captureDirectory(request, signal),
    ),
  getSourceItem: externalDataActions.getSourceItem,
  getSourceRevision: externalDataActions.getSourceRevision,
  createProviderWriteGrantRequest: externalDataOperations.requestWriteGrant,
});

function routeScopedPostgresCapture(
  request: import("@agent-canvas/shared").CapturePostgresQueryRequest,
  route: AgentSourceAuthorizedRoute,
  signal: AbortSignal,
) {
  const base = routeScopedConnection(route, "postgresql");
  const routeConfig = { ...base.config };
  delete routeConfig.integrationAccessRoute;
  delete routeConfig.integrationRouteInventory;
  delete routeConfig.integrationSetupPlanId;
  if (route.routeKind === "managed_cli") {
    if (!route.routeInventory) throw new Error("The managed psql inventory is unavailable.");
    routeConfig.integrationAccessRoute = "managed_cli";
    routeConfig.integrationRouteInventory = route.routeInventory;
    routeConfig.integrationSetupPlanId = route.setupPlanId;
  }
  const connector = createPostgresConnector({
    getConnection: (id) =>
      id === base.id
        ? {
            ...base,
            config: routeConfig,
            credentialBindingRef: base.credentialBindingRef,
          }
        : undefined,
    resolveCredential: (id) => {
      if (id !== base.id) return undefined;
      return routeSecretValue(route, ["password"]);
    },
    captureStore: externalCaptureStore,
    localHostId: hostId,
    onManagedCliVersionDrift: (setupPlanId) =>
      void managedCliInstallations.recordVersionDriftForSetupPlan(setupPlanId),
  });
  return connector.captureQuery(request, signal);
}

function routeScopedNotionConnector(route: AgentSourceAuthorizedRoute) {
  const connection = routeScopedConnection(route, "notion");
  return createNotionConnector({
    getConnection: (id) => (id === connection.id ? connection : undefined),
    resolveCredential: (id) =>
      id === connection.id ? routeSecretValue(route, ["access_token", "token"]) : undefined,
    captureStore: externalCaptureStore,
    localHostId: hostId,
  });
}

function routeScopedLocalFileConnector(route: AgentSourceAuthorizedRoute) {
  const connection = routeScopedConnection(route, "local-files");
  return createLocalFileConnector({
    localHostId: hostId,
    getConnection: (id) => (id === connection.id ? connection : undefined),
    captureStore: externalCaptureStore,
    contentStore,
    assertLocalWritable,
    assertLocalPathApproved,
  });
}

function routeScopedLinearConnector(route: AgentSourceAuthorizedRoute) {
  const connection = routeScopedConnection(route, "linear");
  return createLinearConnector({
    getConnection: (id) => (id === connection.id ? connection : undefined),
    resolveCredential: (id) =>
      id === connection.id ? routeSecretValue(route, ["access_token", "token"]) : undefined,
    captureStore: externalCaptureStore,
    localHostId: hostId,
  });
}

function routeScopedTelemetryConnectors(route: AgentSourceAuthorizedRoute) {
  const connection = routeScopedConnection(
    route,
    route.definitionId === "posthog" ? "posthog" : "better-stack",
  );
  return createTelemetryConnectors({
    getConnection: (id) => (id === connection.id ? connection : undefined),
    resolveCredential: (id) => {
      if (id !== connection.id) return undefined;
      return routeSecretValue(route, [route.definitionId === "posthog" ? "api_key" : "password"]);
    },
    captureStore: externalCaptureStore,
    localHostId: hostId,
  });
}

function routeScopedConnection(
  route: AgentSourceAuthorizedRoute,
  expectedKind: import("@agent-canvas/shared").DataConnectionKind,
) {
  const connection = externalDataActions.getConnection(route.instanceId);
  if (!connection || connection.kind !== expectedKind || connection.connectorHostId !== hostId) {
    throw new Error("The route-bound provider connection is unavailable on this host.");
  }
  const binding = integrationFulfillment.getBinding(route.bindingId);
  if (
    !binding ||
    binding.integrationInstanceId !== route.instanceId ||
    binding.hostId !== hostId ||
    binding.state !== "active"
  ) {
    throw new Error("The setup-plan provider credential is unavailable.");
  }
  return {
    ...connection,
    credentialBindingRef: `integration-binding:${route.bindingId}`,
  };
}

async function routeSecretValue(route: AgentSourceAuthorizedRoute, keys: string[]) {
  const binding = integrationFulfillment.getBinding(route.bindingId);
  if (
    !binding ||
    binding.state !== "active" ||
    binding.integrationInstanceId !== route.instanceId
  ) {
    throw new Error("The setup-plan provider credential is unavailable.");
  }
  const secret = await integrationFulfillment.readBindingSecret(route.bindingId);
  try {
    const value = keys.map((key) => secret[key]).find((candidate) => candidate);
    if (!value) throw new Error("The setup-plan provider credential is incomplete.");
    return value;
  } finally {
    for (const key of Object.keys(secret)) secret[key] = "";
  }
}

async function trackedAgentSourceCapture<T extends { connectionId: string }>(
  connectionId: string,
  kind: string,
  path: string,
  request: T,
  localCapture: (
    signal: AbortSignal,
  ) => Promise<import("@agent-canvas/shared").CaptureSourceResponse>,
) {
  return (
    await externalDataOperations.execute({
      connectionId,
      kind,
      work: (signal) =>
        connectorHostDistribution.capture(path, request, () => localCapture(signal), signal),
    })
  ).result;
}

const contextMaterializations = createContextMaterializations({
  db,
  client: daemonDatabase.client,
  buildAuditRow: externalDataAudit.buildRow,
  contentStore,
  rootDir: materializationDir,
  hostId,
  now,
  recordAudit: externalDataAudit.record,
});
void contextMaterializations.reconcileHolds().catch(() => {
  console.error("Context materialization hold reconciliation failed.");
});
const contextDistribution = createContextDistribution({
  localHostId: hostId,
  db,
  client: daemonDatabase.client,
  buildAuditRow: externalDataAudit.buildRow,
  now,
  contentStore,
  materializations: contextMaterializations,
  listHosts,
  assertHostWritable,
  fetchSignedJson,
  signedRequestHeaders,
  localSourceBaseUrl: () => `http://${bindHost}:${port}`,
  transferStagingRoot: join(dataDir, "fleet-transfer-staging"),
  recordAudit: externalDataAudit.record,
});
const workspaceTransferService = createWorkspaceTransferService({
  localHostId: hostId,
  contentStore,
  stagingRoot: join(dataDir, "session-workspace-relocations"),
  listHosts,
  signedRequestHeaders,
  assertLocalPathApproved,
  workspaceRoots: localApprovedRoots,
  gitPath: commandPath("git") || "git",
  githubCliPath: commandPath("gh") || "gh",
});
const externalSessionContext = createExternalSessionContext({
  localHostId: hostId,
  distribution: contextDistribution,
  materializations: contextMaterializations,
  recordAudit: externalDataAudit.record,
});

const canvasActions = createDaemonCanvasActions({
  db,
  canvasId,
  now,
  emitCanvasDelta,
  listSessions,
  getSession,
  listEvents,
  listContexts,
  refreshProjects,
  listHosts,
  localSessionReview,
  assertLocalWritable,
  createSession,
  contextPackageRetrievalBaseUrl: `http://${
    bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost
  }:${port}`,
});
const {
  listCanvasNodes,
  listCanvases,
  listCanvasLinks,
  listCanvasFrames,
  createCanvas,
  loadCanvasDocument,
  applyCanvasDocumentMutations,
  askCanvasAi,
  getCanvasContextPackage,
  getCanvasAgentTaskReview,
  runCanvasAgentTask,
  createCanvasWorkspace,
  addCanvasWorkspaceMember,
  acceptCanvasProposal,
  rejectCanvasProposal,
  composeCanvasContext,
  finalizeCanvasNodeRuns,
  handleCanvasRuntimeEvent,
  runCanvasNode,
} = canvasActions;
/**
 * Reconcile harness outputs from retained Claude events — once per database,
 * not once per boot.
 *
 * This used to load every session's retained runtime events on every start:
 * ~76k rows and 2.2s of blocked event loop on a real database, growing with
 * history, to build an array that the first predicate inside each backfill
 * discarded 99.5% of. Two things were wrong with it independently. The
 * selection is now a SQL predicate, so only the few hundred events that could
 * possibly project are decoded. And it is gated, because these reconcile
 * history recorded before the mappers learned to emit these shapes directly —
 * finished work, with nothing to redo. Live events have taken the direct path
 * for as long as the mappers have existed.
 *
 * An expression index was measured and rejected: it took the query to 15ms but
 * cost 41% on every runtime-event insert, which is the wrong trade for a
 * boot-only cost in a change whose whole purpose is unblocking the hot path.
 */
const CLAUDE_HARNESS_BACKFILL_ID = "claude-harness-outputs-v1";
function reconcileClaudeHarnessOutputs() {
  const done = db
    .prepare("SELECT id FROM daemon_boot_backfills WHERE id = ? LIMIT 1")
    .get(CLAUDE_HARNESS_BACKFILL_ID);
  if (done) return;

  const candidates = listClaudeHarnessBackfillCandidates(db);
  backfillClaudePlanHarnessOutputs(db, candidates);
  backfillClaudeArtifactHarnessOutputs(db, candidates);
  db.prepare("INSERT OR REPLACE INTO daemon_boot_backfills (id, completed_at) VALUES (?, ?)").run(
    CLAUDE_HARNESS_BACKFILL_ID,
    new Date().toISOString(),
  );
}
reconcileClaudeHarnessOutputs();
const sessionEventRecorder = createSessionEventRecorder({
  db,
  client: daemonDatabase.client,
  rawEventDir,
  getSession,
  emitDelta: (delta) => eventBus.emit("delta", delta),
  createAttentionFromEventAsync,
  now,
});
// Admission persists retained snapshots, receipts and sequence heads before
// publication. Incremental SSE replay is bounded memory; restart or eviction
// returns a snapshot from the independent history reader.
const runtimeEventBuffer = createPersistentRuntimeEventBuffer(
  db,
  daemonDatabase.client,
  undefined,
  historyReader.client,
);
const sessionStopFence = createSessionStopFence();

const sessionDeletionActions = createSessionDeletionActions({
  db,
  rawEventDir,
  runtimeDir,
  hookOffsets: claudeHookOffsets,
  hookSeen: claudeHookSeen,
  transcriptSeen: claudeTranscriptSeen,
  transcriptOffsets: claudeTranscriptOffsets,
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  // Route lifecycle cleanup through the provider service (late-bound; the
  // closure runs at delete time, well after `providerService` is initialized).
  cleanupRuntimeAdapter: async (session) => {
    await stopClaudeBackgroundSession(session);
    await providerService.stop(session);
    if (unrecoverableTerminalSessions.delete(session.id)) {
      terminateIncompatibleRmuxServer(session.id);
    }
    contextCapabilityGrants.revokeSession(session.id);
    void agentSessionOrchestrationCapabilities.revokeSession(session.id).catch((error: unknown) => {
      console.error(`Revoking the orchestration credential for \${session.id} failed.`, error);
    });
    removeSessionLibraryOverlay(dataDir, session.id);
  },
  // Delete-time binding teardown (bindings survive stop, drop on delete).
  forgetSessionBinding: (sessionId) => providerService.forgetBinding(sessionId),
  // Drop the RuntimeEvent backfill buffer on delete — both the in-memory cache
  // AND the persisted rows — so a deleted session never resurfaces a stale
  // timeline (in memory or after a restart).
  clearRuntimeEvents: (sessionId) => runtimeEventBuffer.clear(sessionId),
  closeTerminalClients,
  emitDelta: (delta) => eventBus.emit("delta", delta),
  now,
});
const sessionStopActions = createSessionStopActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  // Route the stop through the provider service so cleanup goes via the single
  // provider path (late-bound; see the deletion action above).
  cleanupRuntimeAdapter: async (session) => {
    await stopClaudeBackgroundSession(session);
    await providerService.stop(session);
    if (unrecoverableTerminalSessions.delete(session.id)) {
      terminateIncompatibleRmuxServer(session.id);
    }
    contextCapabilityGrants.revokeSession(session.id);
    void agentSessionOrchestrationCapabilities.revokeSession(session.id).catch((error: unknown) => {
      console.error(`Revoking the orchestration credential for \${session.id} failed.`, error);
    });
    clearSessionLibraryOverlay(dataDir, session.id);
  },
  closeTerminalClients,
  updateSessionStatus,
  recordEvent,
  beforeStop: async (session) => {
    if (!["finished", "failed", "stopped", "archived"].includes(session.status))
      updateSessionStatus(session.id, "stopping");
    if (readMaestro(db, "maestro_conversations", session.id))
      await maestroService?.interrupt(session.id);
    await drainRuntimeEvents();
  },
  confirmStopped: async (session) => {
    emitCliRuntimeEvent(session.id, {
      type: "session_status",
      status: "stopped",
      termination: { reason: "stop" },
    });
    await drainRuntimeEvents();
  },
});
const sessionResumeActions = createSessionResumeActions({
  getSession,
  listContexts,
  workspaceExists: (path) => existsSync(path),
  remoteHostForSession,
  fetchSignedJson,
  assertLocalWritable,
  assertHostWritable,
  resolveSessionAttention,
  resumeRuntime: async (session, context) => {
    // Refresh generated tools and credentials without discarding provider history.
    const assertResumeCurrent = sessionStopFence.resumeGuard(session.id);
    if (readMaestro(db, "maestro_conversations", session.id)) {
      await maestroService?.ensureRuntime(session.id);
      assertResumeCurrent();
      conversationService.drain(session.id);
      await maestroService?.wake();
      return;
    }
    // Missing required credentials fail preparation, including on resume.
    await prepareAmendedLibraryOverlay(session);
    assertResumeCurrent();
    await providerService.resume(session, context);
    await drainRuntimeEvents();
  },
});
const workspaceReprovisionActions = createWorkspaceReprovisionActions({
  getSession,
  listContexts,
  persistContext,
  remoteHostForSession,
  fetchSignedJson,
  assertHostWritable,
  reprovisionWorktree: ({ context, baseRepoRoot }) =>
    reprovisionSessionWorktree({
      context,
      baseRepoRoot,
      assertLocalWritable,
      assertLocalPathApproved,
    }),
});
const remoteSessionLookup = createRemoteSessionLookup({
  pairedRemoteHosts,
  fetchRemoteSessions: (host) =>
    fetchSignedJson<SessionRecord[]>(host, `${host.address}/api/sessions?scope=local`),
  markHostFetchFailed,
});
const sessionWorkspaceCopyRemovalActions = createSessionWorkspaceCopyRemovalActions({
  localHostId: hostId,
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  markLocalCopyRemoved: (sessionId, contextId, removedAt) => {
    markStoredSessionWorkspaceCopyRemoved(db, sessionId, contextId, removedAt);
    const session = getSession(sessionId);
    if (session) eventBus.emit("delta", { kind: "session_status", session } satisfies SseDelta);
  },
});
const runtimeEventReadActions = createRuntimeEventReadActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  replayLocal: (sessionId, afterSequence) => runtimeEventBuffer.replay(sessionId, afterSequence),
});
function assertSessionInputAllowed(sessionId: string) {
  sessionStopFence.assertInputAllowed(sessionId);
  const session = getSession(sessionId);
  if (
    session?.status === "stopped" &&
    hasUnsettledConversationStop(
      session,
      conversationActiveTurn(db, sessionId),
      listPendingConversationSubmissions(db, sessionId),
    )
  )
    throw httpError(
      409,
      "Session stop has not finished saving its conversation. Stop the session again before resuming.",
    );
  if (
    session?.placement &&
    (session.placement.ownerHostId !== hostId || session.placement.conflictingOwnerHostIds?.length)
  ) {
    throw httpError(409, "Session is owned by another host or has conflicting placement.");
  }
  const context = session && listContexts().find((candidate) => candidate.id === session.contextId);
  if (context) workspaceMutationFence.assertInputAllowed(context.path);
  const relocation = getActiveSessionRelocation(db, sessionId);
  if (!relocation) return;
  throw httpError(
    409,
    `Session relocation ${relocation.id} is ${relocation.phase}; new input is fenced until it completes or rolls back.`,
  );
}
const sessionFollowUpActions = createSessionFollowUpActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  assertLocalWritable,
  assertHostWritable,

  recordEvent,
  assertSessionInputAllowed,
  // Route follow-ups through the provider service (late-bound; the closure runs
  // at follow-up time, after `providerService` is initialized).
  followUpRuntime: (session, text) => providerService.followUp(session, text),
  structuredFollowUp: async (session, text) => {
    if (!providerService.providerFor(session).sendStructuredTurn) return undefined;
    await conversationService.submit(session.id, crypto.randomUUID(), { text });
    const event = await recordEvent(session.id, "follow_up_added", "Follow-up queued.", {
      body: text,
    });
    return { session: getSession(session.id)!, event: event! };
  },
});
const sessionRenameActions = createSessionRenameActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  assertLocalWritable,
  assertHostWritable,
  updateSessionTitle: (sessionId, title) => updateSessionTitleInStore(db, sessionId, title, now()),
  renameRuntimeSession: (session, title) => providerService.renameSession(session, title),
  emitDelta: (delta) => eventBus.emit("delta", delta),
});
const sessionDispositionActions = createSessionDispositionActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  assertLocalWritable,
  assertHostWritable,
  updateDisposition: (sessionId, disposition) =>
    updateSessionDispositionInStore(db, sessionId, disposition, now()),
  resolveSessionAttention,
  emitDelta: (delta) => eventBus.emit("delta", delta),
});
const sessionTerminalInputActions = createSessionTerminalInputActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  liveTerminalSessions,
  localHostRecord: upsertHost,
  assertLocalWritable,
  assertHostWritable,
  assertTerminalAllowed,

  now,
  assertSessionInputAllowed,
});
async function applyApprovalAttention(
  approval: import("@agent-canvas/shared").ApprovalLifecycleRecord,
) {
  const session = getSession(approval.sessionId);
  if (!session) return;
  const item = approvalAttentionItem(approval, session.hostId);
  // Persisted atomically with the lifecycle; this callback only broadcasts it.
  eventBus.emit("delta", { kind: "attention", item } satisfies SseDelta);
}
const respondApprovalLifecycle = createApprovalLifecycleService({
  client: daemonDatabase.client,
  now,
  respond: (session, request, occurrence) =>
    providerService.respondToApproval(
      session,
      request.requestId,
      request.decision,
      request.note,
      occurrence,
      request.choiceId,
    ),
  publish: (event, sequence, committed) => {
    runtimeEventBuffer.adopt(event, sequence);
    if (committed) publishCommittedRuntimeEvent(committed);
    else {
      eventBus.emit("delta", { kind: "runtime_event", event, sequence } satisfies SseDelta);
      committedRuntimeEvents.publish(event);
    }
  },
  applyAttention: applyApprovalAttention,
});
const listProviderHumanRequests = (
  session: Parameters<typeof providerService.listPendingHumanRequests>[0],
) =>
  providerService.listPendingHumanRequests(session).filter((request) => {
    if (request.event.type !== "approval_request") return true;
    const approval = request.event.approvalId
      ? getApproval(db, request.event.approvalId)
      : undefined;
    return approval?.state === "pending" && approval.bindingId === request.event.bindingId;
  });

const sessionApprovalActions = createSessionApprovalActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  assertLocalWritable,
  assertHostWritable,

  assertSessionInputAllowed,
  // Route structured approval / user-input answers through the single provider
  // path (late-bound; the closures run at request time, after `providerService`
  // is initialized — same pattern as followUpRuntime above).
  approvalLifecycle: respondApprovalLifecycle,
  respondToUserInputRuntime: async (session, requestId, text) => {
    await providerService.respondToUserInput(session, requestId, text);
    await drainRuntimeEvents();
  },
  listProviderRequestsRuntime: listProviderHumanRequests,
  listProviderResponsesRuntime: async (session) =>
    (await retainedEvents(session.id))
      .flatMap((event) =>
        event.type === "notice" && event.providerResponse ? [event.providerResponse] : [],
      )
      .slice(-10),
});
const sessionTerminalLogActions = createSessionTerminalLogActions({
  getSession,
  remoteHostForSession,
  fetchRemoteText: (_host, url) => fetchText(url, 30_000, { headers: signedRequestHeaders(url) }),
  readRuntimeTerminalLog: (session) => runtimeAdapters.terminalLog(session),
});

const sessionContextResolver = createSessionContextResolver({
  localHostId: hostId,
  refreshContexts,
  readProjects,
  persistProject,
  fleetProjects,
  listContexts,
  createDeployment,
  defaultDeploymentPath,
  assertPathApprovedForHost,
  assertLocalWritable,
  assertLocalPathApproved,
  inferContext,
  persistContext,
  fetchSignedJson,
});

const libraryActions = createDaemonLibraryActions({
  skillsManagerEnabled: true,
  db,
  hostId,
  dataDir,
  repoRoot,
  restartNeededMcpIds: localMcpRestartNeeded,
  localProjectDeployments,
  listHosts,
  upsertHost,
  pairedRemoteHosts,
  markHostFetchFailed,
  fetchSignedJson,
  persistContext,
  createLocalSession,
  getSession,
  now,
});
const {
  localLibrarySnapshot,
  fleetLibrary,
  syncLibrarySkill,
  importLibrarySkill,
  previewLibrarySetup,
  saveLibrarySetup,
  applyLibrarySetup,
  createLibraryPreset,
  updateLibraryPreset,
  deleteLibraryPreset,
  translateLibrarySkill,
  promoteSkillTranslation,
  syncSkillTranslationLink,
  syncLibraryMcp,
  restartLibraryMcp,
  scanLibraryMcps,
  createLibraryMcpDefinition,
  activateLibraryMcp,
  updateLibraryMcpDefinition,
  forgetLibraryMcpDefinition,
  toggleLibraryMcpActivation,
  yankLibraryMcpActivation,
  takeLibraryUnderManagement,
} = libraryActions;

const integrationRouteVerification = createIntegrationRouteVerification({
  hostId,
  catalog: integrationCatalog,
  authorizations: integrationAuthorizations,
  fulfillment: integrationFulfillment,
  now,
  verifyLocalFiles: async (rootPath) => {
    const approvedRoot = await realpath(rootPath);
    assertLocalPathApproved(approvedRoot, "Verify local-files integration root");
    if (!(await stat(approvedRoot)).isDirectory()) {
      throw new Error("The approved local-files integration root is not a directory.");
    }
    return approvedRoot;
  },
  publishDataConnection: externalDataActions.upsertIntegrationConnection,
  recordManagedCliVersionDrift: (setupPlanId) =>
    void managedCliInstallations.recordVersionDriftForSetupPlan(setupPlanId),
  publishMcpDefinition: async (instance, plan, inventory) => {
    const endpoint = `http://127.0.0.1:${port}/mcp/integrations/${encodeURIComponent(instance.id)}`;
    await verifyIntegrationMcpEndpoint({
      inventory,
      endpoint,
      expectedVersion: daemonVersion,
      expectedToolNames: integrationMcpToolNames(instance.definitionId),
    });
    const name = `agent-canvas-${instance.id}`;
    const existing = (await localLibrarySnapshot()).mcps.find((mcp) => mcp.name === name);
    if (
      existing &&
      (existing.definition.transport !== "http" ||
        existing.definition.url !== endpoint ||
        existing.definition.env.length > 0 ||
        existing.definition.headers.length > 0)
    ) {
      throw new Error("The integration MCP definition name conflicts with another Library asset.");
    }
    const definitionResponse = existing
      ? { library: await localLibrarySnapshot() }
      : await createLibraryMcpDefinition({
          name,
          desc: `Daemon-brokered MCP route for ${instance.label}`,
          transport: "http",
          url: endpoint,
        });
    const definition = definitionResponse.library.mcps.find((mcp) => mcp.name === name);
    if (!definition) throw new Error("Integration MCP definition was not persisted.");
    return {
      detail: `Credential-free MCP definition is ready for private ${plan.runtimeAdapters.join(" and ")} session grants.`,
    };
  },
});
const fleetIntegrations = createFleetIntegrations({
  localHostId: hostId,
  catalog: integrationCatalog,
  authorizations: integrationAuthorizations,
  fulfillment: integrationFulfillment,
  routeVerification: integrationRouteVerification,
  capabilityGrants: contextCapabilityGrants,
  listHosts,
  assertHostWritable,
  fetchSignedJson,
  publishRemoteConnection: externalDataActions.mirrorRemoteIntegrationConnection,
});

function listSessions(): SessionRecord[] {
  return sessionReadModel.listSessions();
}

function getSession(sessionId: string): SessionRecord | undefined {
  return sessionReadModel.getSession(sessionId);
}

// Preview environments are DERIVED on read from penv's ledger, `.env.preview`,
// and a liveness probe — nothing about them is persisted here. See
// docs/specs/preview-environment-spec.md.
const previewActions = createPreviewActions({
  localHostId: hostId,
  now,
  listContexts,
});

/**
 * Worktree roots worth probing: the contexts of sessions that are actually
 * live. A provisioned env behind a finished session is still visible on demand
 * through the GET route; it just does not earn a slot in the shared tick.
 */
async function activePreviewRoots(): Promise<Set<string>> {
  const liveContextIds = new Set(listActiveSessionContextIds(db, hostId));
  const roots = await Promise.all(
    listContexts()
      .filter((context) => context.type === "repo_worktree" && liveContextIds.has(context.id))
      .map((context) => canonicalRoot(context.repo?.root ?? context.path)),
  );
  return new Set(roots);
}

const previewTick = createPreviewTick({
  localHostId: hostId,
  now,
  listContexts,
  emitDelta: (delta) => eventBus.emit("delta", delta),
  activeRoots: activePreviewRoots,
});

function listEvents(sessionId?: string): NormalizedEventRecord[] {
  return sessionReadModel.listEvents(sessionId);
}

function listUsage(query: SessionUsageQuery = {}): SessionUsageRecord[] {
  return sessionReadModel.listUsage(query);
}

function refreshKnownAdapterSessionIds() {
  for (const session of listSessions()) {
    if (session.adapterSessionId) continue;
    runtimeAdapters.resolveAdapterSessionId(session);
  }
}

async function fleetSessions(): Promise<SessionRecord[]> {
  return sessionReadModel.fleetSessions();
}

function listSessionPage(query: SessionPageQuery = {}): SessionPage {
  return sessionReadModel.listSessionPage(query);
}

async function fleetSessionPage(query: SessionPageQuery = {}): Promise<SessionPage> {
  const params = sessionPageSearchParams(query);
  return mergeFleetSessionPage({
    local: listSessionPage(query),
    query,
    remoteHosts: pairedRemoteHosts(),
    fetchRemotePage: (host) =>
      fetchSignedJson<SessionPage>(host, `${host.address}/api/sessions/page?${params.toString()}`),
    markHostFetchFailed,
  });
}

const { searchSessions } = createSessionSearchActions({
  authorizedSessionIds: () => {
    if (!deploymentStore.configuration() || !deploymentService.controller) return undefined;
    const actor = deploymentActor.getStore();
    return actor ? deploymentStore.visibleSessionIds(actor.memberId) : [];
  },
  db,
  localHostId: hostId,
  pairedRemoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
});

async function fleetEvents(sessionId?: string): Promise<NormalizedEventRecord[]> {
  return sessionReadModel.fleetEvents(sessionId);
}

async function fleetUsage(query: SessionUsageQuery = {}): Promise<SessionUsageRecord[]> {
  return sessionReadModel.fleetUsage(query);
}

function listUsagePage(query: SessionUsagePageQuery = {}): SessionUsagePage {
  return listUsagePageFromStore(db, query);
}

function usageSummary(query: SessionUsageQuery = {}): UsageSummaryResponse {
  return summarizeUsage(db, query, now());
}

async function fleetUsagePage(query: SessionUsagePageQuery = {}): Promise<SessionUsagePage> {
  const params = usageSearchParams(query, "local");
  return mergeFleetUsagePage({
    local: listUsagePage(query),
    query,
    remoteHosts: pairedRemoteHosts(),
    fetchRemotePage: (host) =>
      fetchSignedJson<SessionUsagePage>(
        host,
        `${host.address}/api/usage/page?${params.toString()}`,
      ),
    markHostFetchFailed,
  });
}

async function fleetUsageSummary(query: SessionUsageQuery = {}): Promise<UsageSummaryResponse> {
  const params = usageSearchParams(query, "local");
  return mergeFleetUsageSummary({
    local: usageSummary(query),
    remoteHosts: pairedRemoteHosts(),
    fetchRemoteSummary: (host) =>
      fetchSignedJson<UsageSummaryResponse>(
        host,
        `${host.address}/api/usage/summary?${params.toString()}`,
      ),
    markHostFetchFailed,
    generatedAt: now(),
  });
}

const sessionReviewActions = createSessionReviewActions({
  getSession,
  listSessionReviewEvents: (sessionId) =>
    getSession(sessionId)?.runtimeSummary
      ? canonicalReviewEvents(db, sessionId)
      : listSessionReviewEventsFromStore(db, sessionId),
  listContexts,
  listAttention,
  remoteHostForSession,
  fetchSignedJson,
});

function localSessionReview(sessionId: string): SessionReviewResponse {
  return sessionReviewActions.localSessionReview(sessionId);
}

async function sessionReview(sessionId: string): Promise<SessionReviewResponse> {
  return sessionReviewActions.sessionReview(sessionId);
}

async function sessionPullRequests(
  sessionId: string,
  refresh = false,
): Promise<SessionPullRequestsResponse> {
  if (getStoredSession(db, sessionId)) {
    const legacy = refresh
      ? await pullRequestService.refreshSession(sessionId)
      : pullRequestService.sessionPullRequests(sessionId);
    return { ...legacy, linkedPullRequests: linkedSourceControlPullRequests(db, sessionId) };
  }
  const remote = await remoteHostForSession(sessionId);
  if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
  return fetchSignedJson<SessionPullRequestsResponse>(
    remote,
    `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/pull-requests${
      refresh ? "?refresh=true" : ""
    }`,
    30_000,
  );
}

const sessionDiffActions = createSessionDiffActions({
  getSession,
  listContexts,
});

async function deleteSession(sessionId: string) {
  return sessionDeletionActions.deleteSession(sessionId);
}

async function stopSession(sessionId: string) {
  return sessionStopFence.run(sessionId, () => sessionStopActions.stopSession(sessionId));
}

async function resumeSession(sessionId: string) {
  assertSessionInputAllowed(sessionId);
  return sessionResumeActions.resumeSession(sessionId);
}

async function reprovisionSessionWorkspace(sessionId: string) {
  return workspaceReprovisionActions.reprovisionSessionWorkspace(sessionId);
}

/**
 * The consequences of a status transition that actually happened.
 *
 * Shared by the synchronous path and the awaited one so the two cannot drift.
 * None of these reads or writes `attention_items` — checked, because the fused
 * operation resolves attention BEFORE these run, where the synchronous path
 * resolved it after. Nothing here observes that difference.
 */
function applySessionStatusFollowUps(sessionId: string, status: SessionStatus) {
  contextWorkActions.updateForSession(sessionId, status);
  if (["finished", "failed", "stopped", "archived"].includes(status)) {
    contextCapabilityGrants.revokeSession(sessionId);
    void agentSessionOrchestrationCapabilities.revokeSession(sessionId).catch((error: unknown) => {
      console.error(`Revoking the orchestration credential for \${sessionId} failed.`, error);
    });
    clearSessionLibraryOverlay(dataDir, sessionId);
  }
  // Keep the persisted provider binding's status in lockstep with the session
  // (no-op when the session has no binding). This is the single choke point for
  // status transitions, so binding status stays accurate through one path.
  providerService.updateBindingStatus(sessionId, status);
}

function updateSessionStatus(sessionId: string, status: SessionStatus) {
  if (!sessionEventRecorder.updateSessionStatus(sessionId, status)) return;
  applySessionStatusFollowUps(sessionId, status);
}

const adapterSessionIdWaiters = new Map<string, Set<(adapterSessionId: string) => void>>();

function updateSessionAdapterSessionId(sessionId: string, adapterSessionId: string) {
  sessionEventRecorder.updateSessionAdapterSessionId(sessionId, adapterSessionId);
  // Keyed point read, not scan-then-find: the latter read every binding row and
  // decoded each one's JSON payload in order to keep one.
  const binding = getProviderSessionBinding(db, sessionId);
  if (binding) upsertProviderSessionBinding(db, { ...binding, adapterSessionId });
  const waiters = adapterSessionIdWaiters.get(sessionId);
  if (!waiters) return;
  adapterSessionIdWaiters.delete(sessionId);
  for (const resolve of waiters) resolve(adapterSessionId);
}

function updateStructuredSessionIdentity(
  providerInstanceId: string,
  sessionId: string,
  nativeId: string,
) {
  const session = getStoredSession(db, sessionId);
  const current = providerService.getBinding(sessionId);
  // A compatible Codex profile confirms readiness before the service changes
  // ownership. An exact unchanged ID needs no write from the target connection.
  if (
    current?.providerInstanceId !== providerInstanceId &&
    nativeId.trim() &&
    session?.adapterSessionId === nativeId.trim() &&
    current?.adapterSessionId === nativeId.trim()
  )
    return;
  const next = authoritativeNativeBinding(session, current, providerInstanceId, nativeId);
  if (!session || !current || !next)
    throw new Error("Native session identity does not match the selected provider binding.");
  persistNativeIdentity(db, session, current, next, now());
  // Preserve separately persisted runtime metadata while synchronizing the map.
  const persisted = getProviderSessionBinding(db, sessionId);
  if (!persisted) throw new Error("Native provider binding disappeared after identity adoption.");
  providerService.persistRuntimeBinding(persisted);
  const updated = getSession(sessionId);
  if (updated) eventBus.emit("delta", { kind: "session_status", session: updated });
  const waiters = adapterSessionIdWaiters.get(sessionId);
  if (!waiters) return;
  adapterSessionIdWaiters.delete(sessionId);
  for (const resolve of waiters) resolve(next.adapterSessionId!);
}

async function waitForAdapterSessionId(
  sessionId: string,
  previousAdapterSessionId?: string,
  timeoutMs = 30_000,
) {
  const current = getStoredSession(db, sessionId)?.adapterSessionId;
  if (current && current !== previousAdapterSessionId) return current;
  return new Promise<string>((resolve, reject) => {
    const waiters = adapterSessionIdWaiters.get(sessionId) ?? new Set();
    const onAdapterSessionId = (adapterSessionId: string) => {
      clearTimeout(timer);
      waiters.delete(onAdapterSessionId);
      if (waiters.size === 0) adapterSessionIdWaiters.delete(sessionId);
      if (!adapterSessionId || adapterSessionId === previousAdapterSessionId) {
        reject(new Error("Relocated provider did not create a new native session identity."));
      } else {
        resolve(adapterSessionId);
      }
    };
    waiters.add(onAdapterSessionId);
    adapterSessionIdWaiters.set(sessionId, waiters);
    const timer = setTimeout(() => {
      waiters.delete(onAdapterSessionId);
      if (waiters.size === 0) adapterSessionIdWaiters.delete(sessionId);
      reject(new Error("Timed out waiting for the relocated provider session identity."));
    }, timeoutMs);
    timer.unref();
  });
}

function updateSessionAdapterParentSessionId(sessionId: string, adapterParentSessionId: string) {
  sessionEventRecorder.updateSessionAdapterParentSessionId(sessionId, adapterParentSessionId);
}

function recordEvent(
  sessionId: string,
  type: NormalizedEventType,
  summary: string,
  options: { level?: EventLevel; body?: string; raw?: unknown } = {},
) {
  return sessionEventRecorder.recordEvent(sessionId, type, summary, options);
}

const recordUsage: Parameters<typeof createCodexJsonLineIngestor>[0]["recordUsage"] = (
  sessionId,
  usage,
  options = {},
) => {
  sessionEventRecorder.recordUsage(sessionId, usage, options);
};

const { ingestCodexTerminalJsonLines } = createCodexJsonLineIngestor({
  recordEvent: recordProviderDiagnostic,
  recordUsage,
  // The bound PTY profile maps any native JSON found in terminal output.
  // This late-bound closure runs only after module initialization.
  onJsonEvent: (sessionId, event, rawLine) =>
    cliProviderForSession(sessionId)?.ingestCodexJsonEvent(sessionId, event, rawLine),
});
const { ingestTranscriptFromHookRecord, ingestClaudeTranscript } = createClaudeTranscriptIngestor({
  reader: historyReader.client,
  transcriptSeen: claudeTranscriptSeen,
  transcriptOffsets: claudeTranscriptOffsets,
  recordEvent: recordProviderDiagnostic,
  recordUsageBatch: async (entries) => {
    for (const entry of entries) {
      const session = getSession(entry.sessionId);
      if (!session) continue;
      const timestamp = entry.options?.timestamp ?? now();
      runtimeEventCoalescer.push({
        sessionId: entry.sessionId,
        providerInstanceId:
          providerService.getBinding(entry.sessionId)?.providerInstanceId ?? session.runtimeAdapter,
        providerKind: session.runtimeAdapter,
        runtimeGenerationId: session.runtimeSummary?.runtimeGenerationId,
        eventId: entry.options?.eventId,
        timestamp,
        type: "usage",
        usage: {
          ...entry.usage,
          id: entry.options?.idSeed ?? randomUUID(),
          sessionId: entry.sessionId,
          timestamp,
        },
        replaceExisting: entry.options?.replaceExisting,
      });
    }
    await drainRuntimeEvents();
  },
  eventAlreadyRecorded,
  needsStatusReconciliation: (sessionId, childId) =>
    needsClaudeTranscriptStatusReconciliation(db, hostId, sessionId, childId),
  taskFactRecoveryIds: (sessionId, childId) =>
    pendingClaudeTaskFactIds(db, hostId, sessionId, childId),
  // Canonical-stream producer for transcript substance; late-bound like the
  // other ingest taps (see onJsonEvent above). The mapper + projection derive
  // the `message` record — this ingestor no longer records substance directly.
  onTranscriptEntry: async (sessionId, entry, sourceId, options) => {
    const provider = cliProviderForSession(sessionId);
    if (!provider)
      throw new Error("Claude transcript runtime is unavailable; retaining source cursor.");
    if (shuttingDown) throw new Error("Daemon is draining; retaining transcript cursor.");
    provider.ingestClaudeTranscriptEntry(sessionId, entry, sourceId, {
      ...options,
      // The owned hook/discovery path associates this transcript with the
      // session even when Claude continues under a new native conversation ID.
      ownedTranscript: true,
    });
    await drainRuntimeEvents();
  },
});

const usageBackfillActions = createUsageBackfillActions({
  rawEventDir,
  runtimeDir,
  listSessions,
  recordUsage,
  ingestKnownClaudeRuntimeFiles,
  /**
   * Catch up on usage the live ingest path did not record — events persisted
   * while the daemon was down, or predating that path.
   *
   * Incremental. Each session is read from the mark the last run left, so the
   * steady state examines nothing: `listSessionUsageEventsAfter` seeks on
   * (session_id, seq) and never touches the payload of an event already seen.
   * Reading everything every time cost seconds of blocked thread to discover
   * there was nothing to do.
   *
   * `fromScratch` is the explicit repair path (`POST /api/usage/backfill`): it
   * forgets the marks so the next pass re-examines all retained history.
   *
   * Bounded per session rather than in one pass, and awaited: the writes go
   * through the same worker op as the hot path, so a long catch-up yields
   * between sessions instead of occupying the write lane in one block and
   * delaying live deltas behind it.
   */
  ingestRuntimeUsageEvents: async ({ fromScratch = false } = {}) => {
    if (fromScratch) await clearUsageReconciliationCursors(daemonDatabase.client);
    const cursors = readUsageReconciliationCursors(db);

    for (const session of listSessions()) {
      const from = cursors.get(session.id) ?? 0;
      const { events, nextSequence } = await historyReader.client.call("read_usage_events", {
        sessionId: session.id,
        afterSequence: from,
      });
      if (nextSequence <= from) continue;

      // Resolved once per session, not once per event: it depends only on the
      // session, so calling it per event repeated the same two lookups for
      // every event that session had ever recorded.
      const model = events.length ? reportingModelForRuntimeEvent(session.id) : undefined;
      for (const event of events) {
        await recordRuntimeEventUsage(event, sessionEventRecorder.recordUsageAsync, { model });
      }
      await writeUsageReconciliationCursor(daemonDatabase.client, session.id, nextSequence, now());
    }
  },
});

const ingestClaudeHookEvents = createClaudeHookEventIngestor({
  reader: historyReader.client,
  state: {
    hookOffsets: claudeHookOffsets,
    hookSeen: claudeHookSeen,
  },
  recordEvent: recordProviderDiagnostic,
  updateSessionAdapterSessionId,
  ingestTranscriptFromHookRecord,
  // Canonical-stream producer; late-bound (see onJsonEvent above).
  onHookRecord: async (sessionId, hookRecord, sourceId) => {
    const provider = cliProviderForSession(sessionId);
    if (!provider) throw new Error("Claude hook runtime is unavailable; retaining source cursor.");
    if (shuttingDown) throw new Error("Daemon is draining; retaining hook cursor.");
    provider.ingestClaudeHookRecord(sessionId, hookRecord, sourceId);
    await drainRuntimeEvents();
  },
});

async function applyClaudeAuthenticationState(sessionId: string, state: ClaudeAuthenticationState) {
  if (state === "ready") {
    claudeAuthenticationRequiredSessions.delete(sessionId);
    claudeAuthenticationRecoverySessions.delete(sessionId);
    return;
  }
  claudeAuthenticationRecoverySessions.delete(sessionId);
  if (claudeAuthenticationRequiredSessions.has(sessionId)) return;
  claudeAuthenticationRequiredSessions.add(sessionId);
  // This is a diagnostic inferred from provider output, not an invented native interaction.
  emitCliRuntimeEvent(sessionId, {
    type: "notice",
    text: "Claude Code login is required. Complete /login, then send a follow-up to resume in an authenticated runtime.",
  });
}

/** CLI runner port: provider diagnostics and status enter the canonical boundary. */
function emitCliRuntimeEvent(
  sessionId: string,
  event: import("@agent-canvas/shared").BareRuntimeEvent,
) {
  const provider = cliProviderForSession(sessionId);
  if (provider) provider.ingestRuntimeEvent(sessionId, event);
  else {
    const session = getSession(sessionId);
    if (session)
      runtimeEventCoalescer.push({
        ...event,
        sessionId,
        providerInstanceId:
          providerService.getBinding(sessionId)?.providerInstanceId ?? session.runtimeAdapter,
        providerKind: session.runtimeAdapter,
        timestamp: now(),
        runtimeGenerationId: session.runtimeSummary?.runtimeGenerationId,
      } as RuntimeEvent);
  }
}
async function emitProviderFact(
  sessionId: string,
  event: import("@agent-canvas/shared").BareRuntimeEvent,
) {
  emitCliRuntimeEvent(sessionId, event);
  await drainRuntimeEvents();
}
async function recordProviderDiagnostic(
  sessionId: string,
  type: NormalizedEventType,
  summary: string,
  options: { level?: EventLevel; body?: string; raw?: unknown } = {},
): Promise<NormalizedEventRecord | undefined> {
  emitCliRuntimeEvent(
    sessionId,
    type === "session_failed"
      ? {
          type: "error",
          message: `${summary}${options.body ? ` ${options.body}` : ""}`,
          fatal: true,
        }
      : { type: "notice", text: `${summary}${options.body ? ` ${options.body}` : ""}` },
  );
  await drainRuntimeEvents();
  return undefined;
}

const ingestCodexRollout = createCodexRolloutIngestor({
  reader: historyReader.client,
  cursors: codexRolloutOffsets,
  codexHomeForSession(sessionId) {
    const session = getSession(sessionId);
    return session && sessionLibraryOverlayRuntime(dataDir, session)?.processEnv?.CODEX_HOME;
  },
  async onEntry(sessionId, entry, sourceId) {
    cliProviderForSession(sessionId)?.ingestCodexRolloutEntry(sessionId, entry, sourceId);
    await drainRuntimeEvents();
  },
});
const ptyTerminalRegistration = createPtyTerminalRegistration({
  liveTerminalSessions,
  getSession,
  emitRuntimeEvent: emitProviderFact,
  updateSessionAdapterSessionId,

  ingestClaudeHookEvents,
  ingestCodexTerminalJsonLines,
  ingestCodexRollout,
  findCodexSessionId,
  discoverCodexSessionId: (session, codexHome) =>
    historyReader.client.call("discover_codex_session_id", {
      session,
      codexHome,
    }),
  // Canonical-stream producers; late-bound (see onJsonEvent above).
  onChunk: (sessionId, chunk) => cliProviderForSession(sessionId)?.ingestPtyChunk(sessionId, chunk),
  onExit: (sessionId, outcome) =>
    cliProviderForSession(sessionId)?.ingestTerminalExit(sessionId, outcome.exitCode, outcome),
  onAttachmentLost: (sessionId) => {
    closeTerminalClients(sessionId, 1012, "Terminal attachment lost; reconnecting");
    terminalAttachmentRecovery.request(sessionId);
  },
});
const liveTerminalRecovery = createLiveTerminalRecovery({
  runtimeDir,
  liveTerminalSessions,
  listRecoverySessions: () => {
    const instances = listProviderInstances(db);
    return listActiveTerminalSessions(db, hostId).map((session) => ({
      ...session,
      transport: instances.find(
        (instance) => instance.id === getProviderSessionBinding(db, session.id)?.providerInstanceId,
      )?.transport,
    }));
  },
  sessionExists: (sessionId) => Boolean(getStoredSession(db, sessionId)),
  listContexts,
  emitRuntimeEvent: emitProviderFact,

  registerClaudeTerminal,
  registerCodexTerminal,
  unrecoverableTerminalSessions,
  recoverOrphanSession: (sessionId, cwd) =>
    recoverOrphanTerminalSession({
      db,
      sessionId,
      hostId,
      contexts: listContexts(),
      cwd,
      observedAt: now(),
    }),
});
// The enabled provider instances (the profile catalog). Re-queried each call so
// it reflects the persisted `provider_instances` table; shared by the snapshot
// and the GET /api/provider-instances route.
const listEnabledProviderInstances = () =>
  listProviderInstances(db).filter(
    (instance) => instance.enabled && isSupportedProviderInstance(instance),
  );
const sessionLaunchManagerRef: {
  current?: ReturnType<typeof createSessionLaunchManager>;
} = {};
const pullRequestService = createPullRequestService({
  db,
  github: createOctokitPullRequestClient(),
  sessionById: (sessionId) => getStoredSession(db, sessionId),
  contextById: (contextId) => listContexts().find((context) => context.id === contextId),
  onUpdate: ({ pullRequest, associations }) =>
    eventBus.emit("delta", {
      kind: "pull_request",
      pullRequest,
      associations,
    } satisfies SseDelta),
});
const snapshotActions = createSnapshotActions({
  localHostId: hostId,
  fetchSnapshot: (host) =>
    fetchSignedJson<SnapshotResponse>(host, `${host.address}/api/snapshot?scope=local`, 10_000),
  persistHost,
  getTrustRecord,
  upsertHost,
  listHosts,
  refreshContexts,
  refreshProjects,
  listSessions,
  listSessionLaunches: () => sessionLaunchManagerRef.current?.list() ?? [],
  listWorkspaceCleanups: () => workspaceCleanupManager.list(),
  listSnapshotEvents: (sessionIds) =>
    listRecentEvents(db, sessionIds, SNAPSHOT_EVENT_CAP_PER_SESSION),
  listProviderInstances: listEnabledProviderInstances,
  listPullRequests: pullRequestService.listPullRequests,
  listSessionPullRequests: pullRequestService.listAssociations,
  localSecretsSnapshot: () => localSecretsSnapshot().secrets,
  listAttention,
  listCanvases,
  listCanvasNodes,
  listCanvasLinks,
  listCanvasFrames,
});
const bootstrapActions = createBootstrapActions({
  localHostId: hostId,
  now,
  upsertHost,
  listHosts,
  getTrustRecord,
  listContexts,
  readProjects,
  listBootstrapSessions: sessionReadModel.listBootstrapSessions,
  listBootstrapEvents: (sessionIds) => listRecentEvents(db, sessionIds, 5),
  listAttention,
  listCanvases,
  listProviderInstances: listEnabledProviderInstances,
  listPullRequests: pullRequestService.listPullRequests,
  listSessionPullRequests: pullRequestService.listAssociations,
  listSessionLaunches: () => sessionLaunchManagerRef.current?.list() ?? [],
  listWorkspaceCleanups: () => workspaceCleanupManager.list(),
  fetchBootstrap: (host) =>
    fetchSignedJson<BootstrapResponse>(host, `${host.address}/api/bootstrap?scope=local`, 2_500),
  markHostFetchFailed,
  listCachedBootstraps: () => listBootstrapCache(db),
  recordBootstrapSuccess: (remoteHostId, bootstrap, observedAt) =>
    daemonDatabase.client.call("record_bootstrap_success", {
      hostId: remoteHostId,
      // Serialized here rather than in the operation: the response is the whole
      // fleet view, and it would otherwise be structured-cloned across the
      // thread only to be stringified on the far side.
      bootstrapJson: JSON.stringify(bootstrap),
      observedAt,
    }),
  recordBootstrapFailure: (remoteHostId, attemptedAt, error) =>
    daemonDatabase.client.call("record_bootstrap_failure", {
      hostId: remoteHostId,
      attemptedAt,
      error,
    }),
});
const sessionLifecycleActions = createSessionLifecycleActions({
  db,
  localHostId: hostId,
  defaultCanvasId: canvasId,
  now,
  runtimeAdapters: () => runtimeAdapters,
  providerService: () => providerService,
  assertLocalWritable,
  assertHostWritable,
  assertRuntimeAllowed,
  upsertHost,
  listHosts,
  listContexts,
  getSession,
  insertSession: (session) => {
    const context = listContexts().find((candidate) => candidate.id === session.contextId);
    insertSessionIntoStore(db, {
      ...session,
      disposition: session.disposition ?? "open",
      contextSnapshot:
        session.contextSnapshot ?? (context ? sessionContextSnapshotFor(context) : undefined),
    });
  },
  listCanvasNodes,
  emitCanvasDelta,
  recordEvent,
  updateSessionAdapterParentSessionId,
  createWorktreeContext,
  resolveLocalSessionContext,
  cleanupCreatedContext: async (context) => {
    await localContextCleanupActions.cleanupContext(context.id);
  },
  resolveLibraryOverlay: resolveLocalLibraryOverlay,
  prepareLibraryOverlay: prepareLocalLibraryOverlay,
  beforeProviderStart: async ({ session, request, orchestrationCapabilityId }) => {
    await deploymentService.prepareSession(session, request);
    if (deploymentStore.configuration() && session.runtimeAdapter === "codex-cli") {
      const instance = getProviderInstance(db, request.providerInstanceId ?? "codex-app-server");
      if (instance?.transport !== "codex-app-server")
        throw httpError(400, "ChatGPT plan sessions require the Codex app-server profile.");
    }
    await automationExecution?.beforeStart(session);
    bindWorkflowExtractionBeforeProviderStart({
      db,
      actions: workflowExtractionActions,
      session,
      request,
      orchestrationCapabilityId,
    });
    await conversationService.prepareInitial(session, request);
  },
  prepareForkLibraryOverlay: prepareLocalForkLibraryOverlay,
  prepareLibraryAssets: (request) => libraryActions.prepareSessionLibraryAssets(request),
  prepareExternalContext: externalSessionContext.prepare,
  bindExternalContext: externalSessionContext.bindSession,
  resolveRemoteSessionRequest,
  assertRemoteSessionContextApproved,
  fetchSignedJson,
  remoteHostForSession,
});

/**
 * Creates executing in this process right now, so the allocation route can tell a
 * waiting caller "still working" instead of leaving it to guess from elapsed time.
 */
const launchProgress = createLaunchProgressRegistry({ now: () => new Date().toISOString() });

/** This host's own answer for a reserved session id. */
const allocateSession = createSessionAllocationAction({
  getSession: (sessionId) => getStoredSession(db, sessionId),
  getInFlight: (reservedSessionId) => launchProgress.get(reservedSessionId),
  assertLocalWritable,
  assertRuntimeAllowed: (adapter) => assertRuntimeAllowed(upsertHost(), adapter),
  runtimeImplemented: (adapter) =>
    runtimeAdapters.implemented(adapter) ||
    listProviderInstances(db).some(
      (instance) =>
        instance.enabled &&
        instance.kind === adapter &&
        ["codex-app-server", "claude-sdk", "opencode-sdk"].includes(instance.transport),
    ),
});

/**
 * Route the reserved-id question to whichever host would own the session.
 *
 * A local lookup cannot answer for a remote launch — remote sessions never land
 * in this daemon's `sessions` table — so asking locally always said "free" and
 * every retry re-ran a full remote create that then collided on insert.
 */
const resolveAllocation = async (
  launch: { hostId: string; reservedSessionId: string; request: StartSessionRequest },
  signal: AbortSignal,
): Promise<SessionAllocationResponse> => {
  const body: SessionAllocationRequest = {
    reservedSessionId: launch.reservedSessionId,
    runtimeAdapter: launch.request.runtimeAdapter,
  };
  if (!launch.hostId || launch.hostId === hostId) return allocateSession(body);

  const target = listHosts().find((candidate) => candidate.id === launch.hostId);
  if (!target) throw httpError(400, `Unknown host: ${launch.hostId}`);
  try {
    return await fetchSignedJson<SessionAllocationResponse>(
      target,
      `${target.address}/api/sessions/allocations`,
      10_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      },
    );
  } catch (error) {
    // A host that predates this route cannot answer. Treat that as "no opinion"
    // and let the create attempt proceed exactly as it did before — a rollout
    // where the controller leads must not fail every launch onto older hosts.
    if (error instanceof RemoteHttpError && error.status === 404) return { verdict: "available" };
    throw error;
  }
};

const sessionLaunchManager = createSessionLaunchManager({
  db,
  localHostId: hostId,
  now,
  createSession: (request, runtimeOptions) =>
    sessionLifecycleActions.createSession(request, runtimeOptions),
  resolveAllocation,
  emitDelta: (delta) => {
    eventBus.emit("delta", delta);
    if (delta.kind === "session_launch") {
      void maestroService
        ?.wake()
        .catch((error) => console.error("Maestro launch receipt reconciliation deferred.", error));
      void workflowAgentRuntimeRef.current
        ?.handleSessionLaunch(delta.operation)
        .catch((error) => console.error("Workflow agent launch reconciliation failed.", error));
    }
  },
  repositoryKeyForRequest: (request, targetHostId) => {
    const contexts = listContexts();
    const project = request.projectId
      ? readProjects(contexts).projects.find((candidate) => candidate.id === request.projectId)
      : undefined;
    const context = request.contextId
      ? contexts.find((candidate) => candidate.id === request.contextId)
      : undefined;
    const repository =
      project?.repoUrl ??
      context?.repo?.remote ??
      context?.repo?.root ??
      project?.id ??
      context?.id ??
      "workspace";
    return `${targetHostId}:${canonicalRepositoryIdentity(repository)}`;
  },
  cleanupCanceledSession: async (session) => {
    await stopSession(session.id);
    await deleteSession(session.id);
    const context = (await fleetContexts()).records.find(
      (candidate) => candidate.id === session.contextId && candidate.managedBy === "agent-canvas",
    );
    if (context) await contextCleanupActions.cleanupContext(context.id);
  },
});
sessionLaunchManagerRef.current = sessionLaunchManager;
const workflowExtractionAuthoring = createWorkflowExtractionAuthoring({
  db,
  actions: workflowExtractionActions,
  sessionLaunches: sessionLaunchManager,
  now,
});
const selectedWorkflowAuthoringActions = createSelectedWorkflowAuthoringActions({
  store: workflowStore,
  stageAuthoringProposal: async (draft, request, _selection) => {
    if (!request.providerInstanceId || !request.hostId)
      throw httpError(400, "Choose an authoring provider first.");
    const proposal = workflowAuthoringProposals.create(
      {
        goal: `${request.objective}\n\nSelected workflow element (application context; read its definition through proposal tools):\n${JSON.stringify({ selection: request.selection, ...(request.handlerId ? { handlerId: request.handlerId } : {}) })}`,
        workflowId: draft.workflowId,
        expectedRevision: draft.revision,
        expectedLayoutRevision: draft.layoutRevision,
        providerInstanceId: request.providerInstanceId,
        hostId: request.hostId,
        runtimeAdapter: request.runtimeAdapter,
      },
      `selected:${request.idempotencyKey}`,
    );
    return {
      ...(await workflowRouteActions.launchAuthoringProposal(proposal.id, request.idempotencyKey)),
      proposalId: proposal.id,
    };
  },
  launchAuthoringSession: async (idempotencyKey, request) => ({
    operation: sessionLaunchManager.enqueue(idempotencyKey, request),
  }),
});
const preflightAuthoringProvider = (providerInstanceId: string) => {
  const provider = listProviderInstances(db).find(
    (item) => item.id === providerInstanceId && item.hostId === hostId && item.enabled,
  );
  if (!provider) throw httpError(409, "Selected authoring provider is unavailable on its host.");
  preflightAuthoringDirectory(workflowAuthoringWorkspaceDir);
  const directory = join(workflowAuthoringWorkspaceDir, randomUUID());
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  prepareWorkflowAuthoringInstructions(directory);
  const context: import("@agent-canvas/shared").FilesystemContextRecord = {
    id: randomUUID(),
    hostId,
    path: directory,
    type: "controlled_workspace",
    label: "Workflow authoring",
    managedBy: "agent-canvas",
    createdAt: now(),
    lastUsedAt: now(),
  };
  persistContext(context);
  if (provider.kind === "claude-code") preflightClaudeAuthoringExecutable();
  return { contextId: context.id, hostId, runtimeAdapter: provider.kind };
};
const workflowRouteActions = {
  ...workflowActions,
  authoringProposals: workflowAuthoringProposals,
  authoringPrimitives: workflowPrimitiveAuthoringAccess,
  proposalScriptChecks: async (
    proposalId: string,
    command: import("@agent-canvas/shared").WorkflowScriptCheckCommand,
  ) => {
    assertLocalWritable("Manage isolated proposal checks");
    const proposal = workflowAuthoringProposals.get(proposalId);
    if (proposal.revision !== command.expectedRevision)
      throw httpError(409, "The proposal changed. Reload its checks.");
    if (!proposal.executable) throw httpError(409, "Create a candidate before running checks.");
    const scope = proposal.workflowId ?? `authored-${proposalId}`;
    if (command.operation === "run")
      await workflowAuthoringValidation.runChecks(scope, proposal.executable, proposal.layout);
    else if (command.operation === "retry")
      await workflowScriptChecks.retry(scope, command.checkId);
    else workflowScriptChecks.cancel(scope, command.checkId);
    const { issues, readiness } = workflowAuthoringValidation.validate(
      scope,
      proposal.executable,
      proposal.layout,
    );
    return { issues, readiness };
  },
  preflightAuthoringProvider,
  launchAuthoringProposal: async (proposalId: string, idempotencyKey: string) => {
    const proposal = workflowAuthoringProposals.get(proposalId);
    if (proposal.savedWorkflowId) throw httpError(409, "This proposal is already saved.");
    let replaceTerminal = false;
    if (proposal.launchOperationId) {
      const existing = sessionLaunchManager.get(proposal.launchOperationId);
      if (existing.phase === "failed" || existing.phase === "canceled") {
        return { operation: sessionLaunchManager.retry(existing.id) };
      }
      const previous =
        proposal.sessionId &&
        (await fleetSessions()).find((session) => session.id === proposal.sessionId);
      replaceTerminal =
        existing.phase === "ready" &&
        Boolean(
          previous && ["failed", "finished", "stopped", "archived"].includes(previous.status),
        );
      if (!replaceTerminal) return { operation: existing };
    }
    const targetHost =
      proposal.hostId === hostId
        ? undefined
        : listHosts().find((host) => host.id === proposal.hostId);
    if (proposal.hostId !== hostId && !targetHost)
      throw httpError(404, "Selected provider host is unavailable.");
    const preflight = targetHost
      ? await fetchSignedJson<ReturnType<typeof preflightAuthoringProvider>>(
          targetHost,
          `${targetHost.address}/api/workflows/authoring-providers/${encodeURIComponent(proposal.providerInstanceId)}/preflight`,
          10_000,
        )
      : preflightAuthoringProvider(proposal.providerInstanceId);
    if (
      preflight.hostId !== proposal.hostId ||
      preflight.runtimeAdapter !== proposal.runtimeAdapter
    ) {
      throw httpError(409, "Selected authoring provider changed. Choose an available provider.");
    }
    const operation = sessionLaunchManager.enqueueWorkflowAuthoring(idempotencyKey, {
      hostId: proposal.hostId,
      contextId: preflight.contextId,
      runtimeAdapter: proposal.runtimeAdapter,
      providerInstanceId: proposal.providerInstanceId,
      title: `Author · ${proposal.executable?.title ?? proposal.goal.slice(0, 60)}`,
      prompt: proposal.goal,
      mode: "real",
      contextMode: "pinned",
      workflowAuthoring: { proposalId, ownerHostId: hostId },
    });
    workflowAuthoringProposals.bindLaunch(
      proposalId,
      operation.id,
      operation.reservedSessionId,
      replaceTerminal,
    );
    return { operation };
  },
  startSelectedWorkflowAuthoring: selectedWorkflowAuthoringActions.start,
  dispatchAgentEffect: (...args: Parameters<WorkflowAgentRuntime["dispatchAgentEffect"]>) => {
    if (!workflowAgentRuntimeRef.current)
      throw httpError(503, "Workflow agent runtime is not ready.");
    return workflowAgentRuntimeRef.current.dispatchAgentEffect(...args);
  },
  listExecutions: (runId?: string) => workflowAgentRuntimeRef.current?.listExecutions(runId) ?? [],
};
const workflowAgentExecutionStore = createWorkflowAgentExecutionStore({ db });
const workflowDependencyRecovery = createWorkflowDependencyRecoveryCoordinator({
  db,
  dataDir,
  hostId,
  profiles: workflowExecutionProfiles,
  credentialBroker,
  now,
});
const workflowAgentRuntimeRecovery = createWorkflowAgentRuntimeRecoveryCoordinator({
  executions: { findByEffect: workflowAgentExecutionStore.getByEffect },
  now,
});
const workflowExecutionActions = createWorkflowExecutionActions({
  store: workflowExecutionStore,
  scheduler: workflowScheduler,
  agentExecutions: workflowAgentExecutionStore,
  profiles: workflowExecutionProfiles,
  getProviderInstance: (id) => getProviderInstance(db, id),
  assertLocalWritable,
  invocations: workflowInvocationExecutionController,
  recovery: {
    recheckDependency: workflowDependencyRecovery.recheckDependency,
    reconcile: (request) =>
      workflowExecutionStore
        .getRun(request.runId)
        ?.versionSnapshot.executable.steps.some(
          (step) => step.id === request.stepId && step.kind === "script",
        )
        ? createWorkflowScriptRuntimeRecovery(workflowScriptRuntime)(request)
        : workflowAgentRuntimeRecovery.reconcile!(request),
  },
  now,
});
// v3 is a live runtime boundary. Dispatch enters the same durable invocation
// root used by the rest of Canvas, with the Herald dispatch identity supplied
// as the invocation identity so restart recovery adopts instead of duplicating.
let genericWebhookTriggerV3Poller: GenericWebhookTriggerV3Poller | undefined;
const genericWebhookLifecycleSecretRef =
  process.env.AGENT_CANVAS_GENERIC_WEBHOOK_LIFECYCLE_SECRET_REF?.trim();
const genericWebhookLifecycleCredential: { fields?: Record<string, string>; reason?: string } =
  genericWebhookLifecycleSecretRef
    ? await credentialBroker
        .read(genericWebhookLifecycleSecretRef)
        .then((fields) => ({ fields }))
        .catch(() => ({
          reason:
            "Infisical lifecycle credential is unavailable; verify host setup and project access.",
        }))
    : {};
const genericWebhookLifecycleValues = genericWebhookLifecycleCredential.fields;
const genericWebhookLifecycleSecret = genericWebhookLifecycleValues
  ? (genericWebhookLifecycleValues.secret ??
    genericWebhookLifecycleValues.token ??
    Object.values(genericWebhookLifecycleValues)[0])
  : undefined;
const genericWebhookLifecycleDiagnostic =
  genericWebhookLifecycleSecretRef && !genericWebhookLifecycleSecret
    ? (genericWebhookLifecycleCredential.reason ?? "Lifecycle authority credential is unavailable.")
    : undefined;
async function resolveHostCredentialToken(ref: string): Promise<string> {
  const values = await credentialBroker.read(ref);
  const token = values?.token ?? values?.secret ?? (values ? Object.values(values)[0] : undefined);
  if (typeof token !== "string" || token.length === 0)
    throw new Error("Infisical Herald credential reference did not yield a token.");
  return token;
}
const genericWebhookTriggerV3 = createGenericWebhookTriggerService({
  db,
  now,
  lifecycleSecret: genericWebhookLifecycleSecret,
  lifecycleAuthorityDiagnostic: genericWebhookLifecycleDiagnostic,
  validateWorkflowInputs: ({ workflowId, workflowVersion, workflowDigest, triggerId, binding }) => {
    const version = workflowStore.getWorkflowVersion(workflowId, workflowVersion);
    if (!version || version.digest !== workflowDigest)
      throw new Error("Generic webhook release workflow version is unavailable or drifted.");
    validateGenericWebhookWorkflowInputCompatibility({
      binding,
      workflowInputs:
        version.executable.documentSchemaVersion === 5
          ? workflowPrimitiveWebhookPorts(version.executable, triggerId)
          : version.executable.inputs,
    });
  },
  deferDispatch: (messageId) =>
    Boolean(
      db
        .prepare(
          "SELECT 1 FROM canvas_trigger_consumer_leases WHERE message_id = ? AND state = 'acquiring' LIMIT 1",
        )
        .get(messageId),
    ),
  dispatch: async ({ dispatch_id, message_id, release, binding, evaluation, invocation_id }) => {
    const version = workflowStore.getWorkflowVersion(release.workflow_id, release.workflow_version);
    if (!version || version.digest !== release.workflow_digest)
      throw new Error("Generic webhook release workflow version is unavailable or drifted.");
    const trigger = version.executable.triggers.find(
      (candidate) => candidate.kind === "external_event" && candidate.id === release.trigger_id,
    );
    if (!trigger || trigger.kind !== "external_event")
      throw new Error("Generic webhook release trigger is unavailable or drifted.");
    const workflowInputs = prepareGenericWebhookWorkflowInputs({
      binding,
      workflowInputs:
        version.executable.documentSchemaVersion === 5
          ? workflowPrimitiveWebhookPorts(version.executable, release.trigger_id)
          : version.executable.inputs,
      inputs: evaluation.inputs,
    });
    if (version.executable.documentSchemaVersion === 5) {
      const receipt = workflowPrimitivesCoordinator.admitWebhook({
        workflowId: release.workflow_id,
        version: release.workflow_version,
        triggerId: release.trigger_id,
        dispatchId: dispatch_id,
        payload: workflowInputs,
      });
      void workflowPrimitivesCoordinator.tick();
      return { invocation_id, ...(receipt.runId ? { workflow_run_id: receipt.runId } : {}) };
    }
    if (trigger.runtimePolicy.context.kind !== "fixed")
      throw new Error("Subject-repository generic webhook runtime contexts are not available.");
    const profile = workflowExecutionProfiles.get(
      trigger.runtimePolicy.profile.id,
      trigger.runtimePolicy.profile.version,
    );
    if (!profile) throw new Error("Generic webhook runtime profile is unavailable.");
    const run = await workflowInvocationRootLauncher.start({
      runId: invocation_id,
      runPurpose: "external_event",
      triggerProvenance: {
        kind: "herald_generic_webhook",
        version: 3,
        dispatch_id,
        message_id,
        release_id: release.release_id,
        release_digest: release.release_digest,
        source_id: release.source_id,
        trigger_id: release.trigger_id,
        payload: {
          inputs: workflowInputs,
          claims: evaluation.claims,
        },
      },
      request: {
        workflowId: release.workflow_id,
        version: release.workflow_version,
        inputs: workflowInputs,
        execution: {
          contextId: trigger.runtimePolicy.context.contextId,
          providerInstanceId: profile.providerInstanceId,
          runtimeMode: profile.runtimeMode,
          runtimeAdapter: profile.runtimeAdapter,
        },
      },
      actor: { kind: "system", id: "generic-webhook-trigger-v3" },
    });
    return { invocation_id, workflow_run_id: run.id };
  },
  reconcileDispatch: async ({ invocation_id, dispatch_id }) => {
    const receipt = workflowPrimitivesStore.ingressReceipt(dispatch_id);
    if (receipt) {
      void workflowPrimitivesCoordinator.tick();
      return {
        completed: true as const,
        invocation_id,
        ...(receipt.runId ? { workflow_run_id: receipt.runId } : {}),
      };
    }
    const run = workflowExecutionStore.getRun(invocation_id);
    if (!run) return { completed: false as const };
    await workflowInvocationExecutionController.reconcileOwned(invocation_id);
    return { completed: true as const, invocation_id, workflow_run_id: run.id };
  },
  settle: async (input) => {
    if (!genericWebhookTriggerV3Poller) return { durable: false };
    return genericWebhookTriggerV3Poller.settle({
      message_id: input.message_id,
      lease_id: input.lease_id,
      lease_epoch: input.lease_epoch,
      outcome: "ack",
    });
  },
});
if (genericWebhookLifecycleSecret) {
  genericWebhookTriggerV3Poller = createGenericWebhookTriggerV3Poller({
    db,
    service: genericWebhookTriggerV3,
    localHostId: hostId,
    lifecycleSecret: genericWebhookLifecycleSecret,
    resolveCredential: resolveHostCredentialToken,
  });
}
const workflowHeraldManagement = createWorkflowHeraldManagementService({
  db,
  localHostId: hostId,
  assertLocalWritable,
  resolveCredential: resolveHostCredentialToken,
  credentialReferenceAvailable: (ref) => credentialBroker.ownsRef?.(ref) === true,
  recordAudit: (audit) =>
    externalDataAudit.record({
      action: audit.action,
      outcome: audit.outcome,
      policyDecision: "workflow_herald_management",
      detail: {
        actorKind: audit.actorKind,
        actorId: audit.actorId,
        sourceItemId: audit.sourceItemId,
        sourceRevisionId: audit.sourceRevisionId,
        ...(audit.detail ?? {}),
      },
    }),
});
const workflowPreparation = createWorkflowPreparation({
  db,
  hostId,
  contexts: listContexts,
  providers: () => listProviderInstances(db),
  herald: workflowHeraldManagement,
  webhooks: genericWebhookTriggerV3,
  resolveCredential: resolveHostCredentialToken,
  signingSecret: genericWebhookLifecycleSecret,
  controlConnection:
    process.env.AGENT_CANVAS_HERALD_CONTROL_URL &&
    process.env.AGENT_CANVAS_HERALD_CONTROL_CREDENTIAL_REF
      ? {
          url: process.env.AGENT_CANVAS_HERALD_CONTROL_URL,
          credentialRef: process.env.AGENT_CANVAS_HERALD_CONTROL_CREDENTIAL_REF,
          ingressUrl: process.env.AGENT_CANVAS_HERALD_INGRESS_URL,
        }
      : undefined,
  authorizeRegistration: async (bindingId, integrationId) => {
    const binding = integrationFulfillment.getBinding(bindingId);
    if (
      !binding ||
      binding.integrationInstanceId !== integrationId ||
      binding.hostId !== hostId ||
      binding.state !== "active" ||
      !binding.scopes.includes("webhooks:write") ||
      (binding.expiresAt && binding.expiresAt <= now())
    )
      throw new Error(
        "Connect webhook management access for this event source before registration.",
      );
    const instance = integrationCatalog.getInstance(integrationId);
    const urlPrefix =
      instance?.definitionId === "github"
        ? githubWebhookCollectionUrl(instance)
        : instance?.config.webhookCollectionUrl;
    if (typeof urlPrefix !== "string")
      throw new Error("This connection has no authorized webhook collection.");
    const secret = await integrationFulfillment.readBindingSecret(bindingId);
    if (!secret.token) throw new Error("The provider connection credential is unavailable.");
    return { urlPrefix, token: secret.token };
  },
  credentialAvailable: (reference) => credentialBroker.ownsRef?.(reference) === true,
  now,
});
const workflowAuthoringPreparation = createWorkflowAuthoringPreparation({
  proposals: workflowAuthoringProposals,
  preparation: workflowPreparation,
});
const activatePreparedWorkflow = createPreparedWorkflowActivation({
  preparation: workflowPreparation,
  deployments: workflowPrimitiveDeployments,
  coordinator: workflowPrimitivesCoordinator,
});
const genericWebhookTriggerV3RecoveryTimer = setInterval(
  () =>
    void (genericWebhookTriggerV3Poller
      ? genericWebhookTriggerV3Poller.runOnce()
      : genericWebhookTriggerV3.processAvailable()),
  1_000,
);
genericWebhookTriggerV3RecoveryTimer.unref();
const workflowAttentionActions = createWorkflowAttentionReadModel({
  runs: workflowExecutionStore,
  agentExecutions: workflowAgentExecutionStore,
  recoverySupport: {
    commands: true,
    dependencyRecheck: true,
    reconcilers: [WORKFLOW_AGENT_RUNTIME_RECONCILER, WORKFLOW_SCRIPT_RUNTIME_RECONCILER],
  },
});
workflowAgentRuntimeRef.current = createWorkflowAgentRuntime({
  store: workflowStore,
  executions: workflowAgentExecutionStore,
  actions: workflowActions,
  assertLocalWritable,
  assertLocalPathApproved,
  localHostId: hostId,
  getContext: (contextId) => listContexts().find((context) => context.id === contextId),
  getProviderInstance: (instanceId) => getProviderInstance(db, instanceId),
  enqueueSessionLaunch: (idempotencyKey, request, providerLaunchExpectation) =>
    sessionLaunchManager.enqueuePinned(idempotencyKey, request, providerLaunchExpectation),
  findSessionLaunch: (idempotencyKey) =>
    sessionLaunchManager.list().find((operation) => operation.idempotencyKey === idempotencyKey),
  getSession,
  listRuntimeEvents: (sessionId) => runtimeEventBuffer.list(sessionId),
  reportOutcome: async (outcome) => {
    if (!workflowExecutionStore.getRun(outcome.runId)) return;
    await workflowScheduler.reportAgentOutcome(outcome);
    await workflowInvocationExecutionController.reconcileOwned(outcome.runId);
  },
  validateResult: (result, contract) => {
    const errors = contract.outputSchema
      ? validateWorkflowJsonValue(contract.outputSchema, result.outputs, "outputs").map(
          (issue) => issue.message,
        )
      : [];
    return errors.length ? { valid: false as const, errors } : { valid: true as const };
  },
  cancelSessionLaunch: (id) => sessionLaunchManager.cancel(id),
  stopSession,
  raiseAttention: (item) =>
    attentionActions.persistAttention({
      id: stableId(`workflow-agent-attention:${item.executionId}:${item.kind}`),
      hostId,
      sessionId: item.sessionId,
      type: item.kind === "human_boundary" ? "question" : "blocked",
      severity: item.kind === "unknown_completion" ? "high" : "normal",
      title: item.title,
      body: item.message,
      suggestedActions:
        item.kind === "human_boundary"
          ? ["Open the executor session and answer the pending request."]
          : ["Inspect the executor session and reconcile this attempt explicitly."],
      createdAt: now(),
      state: "open",
    }),
});
void workflowScheduler
  .reconcile()
  .then(async () => {
    await workflowControlRuntime.recover();
    await workflowAgentRuntimeRef.current?.reconcilePending();
    workflowScriptRuntime.recover();
    workflowPrimitiveSchedules.start();
    workflowPrimitivesCoordinator.start();
  })
  .catch((error) => console.error("Workflow restart reconciliation failed.", error))
  .finally(() => workflowScheduler.startReconciliationLoop());
let workflowControlTickRunning = false;
const processWorkflowControls = async () => {
  if (workflowControlTickRunning) return;
  workflowControlTickRunning = true;
  try {
    await workflowControlRuntime.recover();
  } catch (error) {
    console.error("Workflow control recovery scan failed.", error);
  } finally {
    workflowControlTickRunning = false;
  }
};
const workflowControlTimer = setInterval(() => void processWorkflowControls(), 1_000);
workflowControlTimer.unref();
const contextWorkActions = createContextWorkActions({
  db,
  hostId,
  catalog: integrationCatalog,
  grants: contextCapabilityGrants,
  createSession,
  stopSession,
  addFollowUp: (sessionId, text) => addFollowUp(sessionId, { text }),
  assertLocalWritable,
  promoteOutputCapture: workOutputPromotion,
  buildCurrentContextPackage: (selection, objective) => {
    const scope = resolveContextScope(db, {
      selectedObjectIds: selection.selectedObjectIds,
      canvasId: selection.canvasId,
      scopeKind: selection.scopeKind,
      explicitExtraObjectIds: selection.explicitExtraObjectIds,
    });
    return buildContextPackage(db, {
      id: randomUUID(),
      objective,
      scope,
      tokenBudget: selection.tokenBudget,
      timestamp: now(),
    }).id;
  },
  resolveRuntimeSnapshot: (sessionId) => {
    const row = db
      .prepare(
        `SELECT binding.provider_instance_id, binding.runtime_payload,
                provider.kind, provider.transport, provider.config,
                provider.enabled, provider.updated_at
         FROM provider_session_bindings binding
         JOIN provider_instances provider ON provider.id = binding.provider_instance_id
         WHERE binding.session_id = ?`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row || Number(row.enabled) !== 1) {
      throw new Error("The work runtime provider instance is unavailable.");
    }
    const config = JSON.parse(String(row.config)) as Record<string, unknown>;
    const runtimePayload = row.runtime_payload
      ? (JSON.parse(String(row.runtime_payload)) as Record<string, unknown>)
      : {};
    return {
      sessionId,
      providerInstanceId: String(row.provider_instance_id),
      providerKind: String(row.kind) as "claude-code" | "codex-cli",
      transport: String(row.transport) as import("@agent-canvas/shared").ProviderTransport,
      providerConfigSha256: hashCanonical(config),
      configuredModel: typeof config.model === "string" ? config.model : undefined,
      reportedModel:
        typeof runtimePayload.reportedModel === "string" ? runtimePayload.reportedModel : undefined,
      modelProvider:
        typeof runtimePayload.modelProvider === "string" ? runtimePayload.modelProvider : undefined,
      providerUpdatedAt: String(row.updated_at),
    };
  },
  now,
});
const captureAgentOutput = createAgentOutputCapture({
  contentStore,
  actions: contextWorkActions,
});

function createClaudeRuntimeFiles(session: SessionRecord, runLabel?: string) {
  return createClaudeRuntimeFilesInDirectory(
    runtimeDir,
    session,
    {
      hookOffsets: claudeHookOffsets,
      hookSeen: claudeHookSeen,
      transcriptSeen: claudeTranscriptSeen,
    },
    runLabel,
  );
}

function ingestKnownClaudeRuntimeFiles() {
  return ingestKnownClaudeRuntimeFilesInDirectory({
    runtimeDir,
    getSession,
    ingestClaudeHookEvents,
  });
}

function backfillUsage(options: { fromScratch?: boolean } = {}) {
  return usageBackfillActions.backfillUsage(options);
}

function eventAlreadyRecorded(
  sessionId: string,
  type: NormalizedEventType,
  summary: string,
  body?: string,
) {
  return sessionEventRecorder.eventAlreadyRecorded(sessionId, type, summary, body);
}

function createWorktreeContext(
  baseContext: FilesystemContextRecord,
  request: StartSessionRequest,
  sessionId: string,
  title: string,
  signal?: AbortSignal,
) {
  return sessionContextResolver.createWorktreeContext(
    baseContext,
    request,
    sessionId,
    title,
    signal,
  );
}

async function resolveLocalSessionContext(
  request: StartSessionRequest,
): Promise<FilesystemContextRecord> {
  return sessionContextResolver.resolveLocalSessionContext(request);
}

async function createLocalSession(request: StartSessionRequest): Promise<StartSessionResponse> {
  return sessionLifecycleActions.createLocalSession(request);
}

async function resolveRemoteSessionRequest(
  request: StartSessionRequest,
  targetHost: HostRecord,
): Promise<StartSessionRequest> {
  return sessionContextResolver.resolveRemoteSessionRequest(request, targetHost);
}

async function assertRemoteSessionContextApproved(
  request: StartSessionRequest,
  targetHost: HostRecord,
) {
  return sessionContextResolver.assertRemoteSessionContextApproved(request, targetHost);
}

async function createSession(
  request: StartSessionRequest,
  runtimeOptions?: Parameters<typeof sessionLifecycleActions.createSession>[1],
): Promise<StartSessionResponse> {
  // Register the reserved id for exactly as long as the create runs. A remote
  // caller polls `/api/sessions/allocations` while it waits, and this is what
  // makes that poll answer `in_progress` rather than `available`.
  const reservedSessionId = runtimeOptions?.reservedSessionId ?? request.reservedSessionId;
  return launchProgress.track(reservedSessionId, (onProgress) =>
    sessionLifecycleActions.createSession(request, {
      ...runtimeOptions,
      onProgress: (progress) => {
        onProgress(progress);
        runtimeOptions?.onProgress?.(progress);
      },
    }),
  );
}

async function forkSession(
  parentSessionId: string,
  request: ForkSessionRequest,
): Promise<ForkSessionResponse> {
  return sessionLifecycleActions.forkSession(parentSessionId, request);
}

async function remoteHostForSession(sessionId: string): Promise<HostRecord | null> {
  return remoteSessionLookup.remoteHostForSession(sessionId);
}

async function addFollowUp(sessionId: string, request: FollowUpRequest) {
  return sessionFollowUpActions.addFollowUp(sessionId, request);
}

async function renameSession(
  sessionId: string,
  request: import("@agent-canvas/shared").RenameSessionRequest,
) {
  return sessionRenameActions.renameSession(sessionId, request);
}

async function setSessionDisposition(
  sessionId: string,
  request: import("@agent-canvas/shared").SetSessionDispositionRequest,
) {
  return sessionDispositionActions.setSessionDisposition(sessionId, request);
}

async function sendTerminalInput(sessionId: string, request: TerminalInputRequest) {
  return sessionTerminalInputActions.sendTerminalInput(sessionId, request);
}

async function respondToApproval(sessionId: string, request: RespondToApprovalRequest) {
  return sessionApprovalActions.respondToApproval(sessionId, request);
}

async function respondToUserInput(sessionId: string, request: RespondToUserInputRequest) {
  return sessionApprovalActions.respondToUserInput(sessionId, request);
}

function findClaudeResumeId(sessionId: string) {
  return findClaudeResumeIdFromEvents(listEvents(sessionId));
}

function findClaudeHookSessionId(sessionId: string) {
  return findClaudeHookSessionIdInRuntime(runtimeDir, sessionId);
}

function readLocalTerminalLog(sessionId: string) {
  return sessionTerminalLogActions.readLocalTerminalLog(sessionId);
}

async function readTerminalLog(sessionId: string) {
  return sessionTerminalLogActions.readTerminalLog(sessionId);
}

function registerClaudeTerminal(
  session: SessionRecord,
  term: LiveTerminalBackend,
  runtimeFiles: { sessionRuntimeDir: string; hookLog: string },
  connect: { summary: string; raw: Record<string, unknown> },
) {
  ptyTerminalRegistration.registerClaudeTerminal(session, term, runtimeFiles, connect);
}

function registerCodexTerminal(
  session: SessionRecord,
  term: LiveTerminalBackend,
  runtimeFiles: { runDir: string; terminalLog: string },
  connect: { summary: string; raw: Record<string, unknown> },
) {
  if (connect.raw.codexRuntime)
    mergeProviderSessionBindingRuntimePayload(db, session.id, {
      codexRuntime: connect.raw.codexRuntime,
    });
  ptyTerminalRegistration.registerCodexTerminal(session, term, runtimeFiles, connect);
}

const claudePtySessionRunner = createClaudePtySessionRunner({
  emitRuntimeEvent: emitProviderFact,
  updateSessionAdapterSessionId,

  createClaudeRuntimeFiles,
  registerClaudeTerminal,
  libraryOverlayFor: (session) => sessionLibraryOverlayRuntime(dataDir, session),
  ...createClaudePtyProfileBindings({
    hostId,
    readProfile: (id) => getProviderInstance(db, id),
    readBinding: (id) => getProviderSessionBinding(db, id),
    writeBinding: (binding, expected) => providerService.persistRuntimeBinding(binding, expected),
  }),
  runtimeGenerationId: (id) => cliProviderForSession(id)?.runtimeGenerationId(id),
});

const codexPtySessionRunner = createCodexPtySessionRunner({
  runtimeDir,
  hasLiveTerminalSession: (sessionId) => liveTerminalSessions.has(sessionId),
  emitRuntimeEvent: emitProviderFact,

  registerCodexTerminal,
  libraryOverlayFor: (session) => sessionLibraryOverlayRuntime(dataDir, session),
  codexBinaryFor: (session) => {
    const binding = getProviderSessionBinding(db, session.id);
    const instance = binding && getProviderInstance(db, binding.providerInstanceId);
    return typeof instance?.config.command === "string"
      ? instance.config.command
      : typeof instance?.config.binPath === "string"
        ? instance.config.binPath
        : commandPath("codex");
  },
});

function startClaudePtySession(
  session: SessionRecord,
  context: FilesystemContextRecord,
  options: { prompt?: string; resumeId?: string; fork?: boolean } = {},
) {
  // Deliberately not awaited: starting a session returns as soon as the PTY is
  // live, and callers do not wait for the run. The rejection still has to land
  // somewhere, or a session that fails to start looks like one that is quiet.
  void claudePtySessionRunner
    .startClaudePtySession(session, context, options)
    .catch((error: unknown) => {
      console.error(`Starting the Claude PTY session ${session.id} failed.`, error);
    });
}

/**
 * Relaunch a live Claude PTY against the same conversation.
 *
 * A harness reads its MCP configuration once at startup, so an amended overlay
 * only reaches a running session by restarting the process — and a restart is
 * only acceptable if the conversation survives it, which `--resume` gives us.
 *
 * The `liveTerminalSessions.delete` BEFORE `kill()` is load-bearing, and is the
 * same order the auth-stale recycle uses: `registerClaudeTerminal`'s exit
 * handler only flips the session to `finished`/`failed` when the map still
 * holds the terminal it is closing. Killing first would flip the status, and
 * `applySessionStatusFollowUps` would then delete the overlay tree we just
 * wrote — the restart would land with no MCP servers at all, the exact opposite
 * of what was asked for.
 *
 * Returns false for anything that is not a live Claude PTY. Every other
 * transport keeps its current servers and picks the amendment up on next start.
 */
function restartClaudePtyForOverlayChange(
  session: SessionRecord,
  context: FilesystemContextRecord,
): boolean {
  const liveTerminal = liveTerminalSessions.get(session.id);
  if (!liveTerminal || session.runtimeAdapter !== "claude-code") return false;
  const resumeId =
    session.adapterSessionId ||
    findClaudeHookSessionId(session.id) ||
    findClaudeResumeId(session.id) ||
    session.id;
  if (!resumeId) return false;
  liveTerminalSessions.delete(session.id);
  try {
    liveTerminal.kill();
  } catch {
    // Starting the replacement is still the best path — the old PTY is already
    // unreachable from here either way.
  }
  startClaudePtySession(session, context, { resumeId });
  return true;
}

const sessionLibraryOverlayAmendActions = createSessionLibraryOverlayAmendActions({
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  assertHostWritable,
  assertLocalWritable,
  assertSessionInputAllowed,
  prepareLibraryAssets: (items, targetHostId) =>
    libraryActions.ensureMcpDefinitionsOnHost(items, targetHostId),
  listContexts,
  resolveLibraryOverlay: resolveLocalLibraryOverlay,
  materializeLibraryOverlay: prepareAmendedLibraryOverlay,
  persistLaunchOptions: (session) =>
    updateSessionLaunchOptions(db, session.id, session.launchOptions, now()),
  recordEvent: (sessionId, kind, summary, options) =>
    recordEvent(
      sessionId,
      kind as Parameters<typeof recordEvent>[1],
      summary,
      options as Parameters<typeof recordEvent>[3],
    ),
  restartInPlace: async (session, context) => restartClaudePtyForOverlayChange(session, context),
  now,
});

async function updateSessionLibraryOverlay(
  sessionId: string,
  request: UpdateSessionLibraryOverlayRequest,
) {
  return sessionLibraryOverlayAmendActions(sessionId, request);
}

function findCodexSessionId(session: SessionRecord) {
  return findCodexSessionIdFromFiles(session, listContexts());
}

function startCodexPtySession(
  session: SessionRecord,
  context: FilesystemContextRecord,
  options: CodexPtySessionOptions,
) {
  void codexPtySessionRunner
    .startCodexPtySession(session, context, options)
    .catch((error: unknown) => {
      console.error(`Starting the Codex PTY session ${session.id} failed.`, error);
    });
}

const runtimeAdapterHandlers: Partial<Record<RuntimeAdapter, RuntimeAdapterHandler>> =
  createRuntimeAdapterHandlers({
    runtimeDir,
    liveTerminalSessions,
    claudeAuthenticationRequiredSessions,
    claudeAuthenticationRecoverySessions,
    listContexts,
    emitRuntimeEvent: emitProviderFact,
    updateSessionAdapterParentSessionId,

    startClaudePtySession,
    findClaudeHookSessionId,
    findClaudeResumeId,
    startCodexPtySession,
    findCodexSessionId,
    resolveRuntimeAdapterSessionId: (session) => runtimeAdapters.resolveAdapterSessionId(session),
  });

const runtimeAdapters = createRuntimeAdapterDispatch({
  handlers: runtimeAdapterHandlers,
  canResolveAdapterSessionId: (session) => {
    const binding = getProviderSessionBinding(db, session.id);
    const instance = getProviderInstance(
      db,
      binding?.providerInstanceId ?? defaultInstanceIdForDriver(session.runtimeAdapter),
    );
    return permitsLegacyIdentityBackfill(instance?.transport);
  },
  onMissingFollowUp: async (session) => {
    await emitProviderFact(session.id, {
      type: "runtime_observation",
      source: session.runtimeAdapter === "codex-cli" ? "codex-pty" : "claude-agents",
      activity: "unavailable",
      reason: "This session is not currently attached to a live process.",
    });
  },
  onResolvedAdapterSessionId: (session, adapterSessionId) =>
    updateSessionAdapterSessionId(session.id, adapterSessionId),
});

// ProviderRuntime facade: every agent-lifecycle op routes through
// `providerService` below — this is the one runtime path, not a shim.
//
// The persisted `provider_instances` table is the single source of truth for
// the registry. We load every seeded instance and construct exactly one
// provider per instance.transport:
//   claude-pty / codex-pty -> the shared CliRuntimeProvider
//     (drives the existing PTY/rmux dispatch),
//   codex-app-server -> a per-instance CodexAppServerProvider,
//   claude-sdk / opencode-sdk -> first-party SDK providers.
// A session opts into a non-default transport via
// `StartSessionRequest.providerInstanceId`; with none set it routes to the
// structured default for new sessions and the historical kind-slug for unbound resumes.
const persistedInstances = listProviderInstances(db).filter(isSupportedProviderInstance);

const lookupSession = (sessionId: string) => getSession(sessionId);
const relocatedClaudeSessionStores = createRelocatedClaudeSessionStores(
  join(dataDir, "session-relocations", "claude-active"),
);

// Each PTY profile carries its own binding identity and configuration.
function buildCliProvider(instance: ProviderInstanceRecord): CliRuntimeProvider {
  return createCliRuntimeProvider({
    instance,
    dispatch: runtimeAdapters,
    lookupSession,
    rootTurnHistory: (id, generationId) => canonicalRootTurnHistory(db, id, generationId),
    writeTerminalInput: (sessionId, bytes) => {
      const liveTerminal = liveTerminalSessions.get(sessionId);
      if (!liveTerminal) return false;
      liveTerminal.write(bytes);
      return true;
    },
    now,
  });
}
function cliProviderForSession(sessionId: string): CliRuntimeProvider | undefined {
  const session = getSession(sessionId);
  if (!session) return undefined;
  const provider = providerService.providerFor(session);
  return provider instanceof CliRuntimeProvider ? provider : undefined;
}

// Construct the provider for a single persisted instance. Factored out of the
// registry-build loop below so the SAME construction serves both startup
// (eagerly, for every seeded row) AND runtime CRUD (lazily, when
// `ProviderService.providerFor` resolves an instance created after boot — the
// no-restart invariant). Every profile gets its own provider object.
function buildProviderForInstance(storedInstance: ProviderInstanceRecord): ProviderRuntime {
  const instance = withProviderDriverDefaults(storedInstance);
  switch (instance.transport) {
    case "claude-pty":
    case "codex-pty":
      return buildCliProvider(instance);
    case "claude-sdk":
      // First-party structured Claude over the Agent SDK's query() generator.
      // Structured approvals + AskUserQuestion via canUseTool, same-id resume, no
      // terminal surface. No hook-injection / transcript
      // tailing.
      return createClaudeSdkProvider({
        instance,
        lookupSession,
        lookupBinding: (id) => getProviderSessionBinding(db, id),
        localHostId: hostId,

        updateAdapterSessionId: (sessionId, nativeId) =>
          updateStructuredSessionIdentity(instance.id, sessionId, nativeId),
        libraryOverlayFor: (session) => sessionLibraryOverlayRuntime(dataDir, session),
        refreshAuthoringOverlay: async (session) => {
          assertSessionInputAllowed(session.id);
          await prepareAmendedLibraryOverlay(session, instance.id);
          const overlay = sessionLibraryOverlayRuntime(dataDir, session);
          if (!overlay) throw new Error("Workflow authoring tool configuration is unavailable.");
          return overlay;
        },
        sessionStoreFor: (session) => relocatedClaudeSessionStores.load(session.id),
        persistBinding: (binding, expected) =>
          providerService.persistRuntimeBinding(binding, expected),
        now,
      });
    case "codex-app-server":
      // Structured JSON-RPC peer to the explicit PTY Codex path (interrupts,
      // structured approvals, thread read/rollback; no terminal surface).
      return createCodexAppServerProvider({
        sessionAuthentication: (session) => deploymentService.runtimeAuthorization(session),
        sessionAuthenticationMode: (session) =>
          deploymentService.executionProfiles.session(session.id)?.profile.authentication,
        sessionModels: (session) => deploymentService.runtimeModels(session),
        onUsageLimit: (sessionId) => {
          void deploymentService.reportUsageLimit(sessionId).catch(() => {});
        },
        instance,
        lookupSession,
        maestroSessionProfile: (session) => {
          const maestro = readMaestro<MaestroConversation>(db, "maestro_conversations", session.id);
          if (maestro) return { model: maestro.configuration.model };
          // Historical Maestro conversations remain readable, but cannot acquire a
          // generic coding profile after their obsolete inference path is removed.
          return undefined;
        },

        updateAdapterSessionId: (sessionId, nativeId) =>
          updateStructuredSessionIdentity(instance.id, sessionId, nativeId),
        updateRuntimeMetadata: (sessionId, metadata) =>
          mergeProviderSessionBindingRuntimePayload(db, sessionId, {
            transport: "codex-app-server",
            ...metadata,
          }),
        libraryOverlayFor: (session) => sessionLibraryOverlayRuntime(dataDir, session),
        now,
      });
    case "opencode-sdk":
      return createOpenCodeProvider({
        instance,
        lookupSession,
        libraryOverlayFor: (session) => sessionLibraryOverlayRuntime(dataDir, session),

        updateAdapterSessionId: (sessionId, nativeId) =>
          updateStructuredSessionIdentity(instance.id, sessionId, nativeId),
        now,
      });
    default:
      return assertNeverTransport(instance.transport);
  }
}

// Build the per-instance registry from the persisted rows.
const providersByInstanceId = new Map<string, ProviderRuntime>();
for (const instance of persistedInstances) {
  providersByInstanceId.set(instance.id, buildProviderForInstance(instance));
}

// Persist provider session bindings in the provider_session_bindings table so a
// restarted daemon can recover which instance each session is bound to.
const providerBindingStore: ProviderBindingStore = {
  load: () => listProviderSessionBindings(db),
  save: (binding) => upsertProviderSessionBinding(db, binding),
  updateStatus: (sessionId, status) => updateProviderSessionBindingStatus(db, sessionId, status),
  remove: (sessionId) => deleteProviderSessionBinding(db, sessionId),
};

const relocationRollbackAuthority = createRelocationRollbackAuthority({
  localHostId: hostId,
  getSession,
  getActiveOperation: (id) => getActiveSessionRelocation(db, id),
});
const providerService = createProviderService({
  now,
  onBindingPromoted: async (binding) => {
    await drainRuntimeEvents();
    const session = getSession(binding.sessionId);
    if (session) eventBus.emit("delta", { kind: "session_status", session } satisfies SseDelta);
  },
  getCurrentSession: getSession,
  resolveClaudeContinuationIdentity: (instance, session, context) =>
    prepareClaudeRuntime({
      instance,
      cwd: context.path,
      localHostId: hostId,
      overlay: sessionLibraryOverlayRuntime(dataDir, session)?.processEnv,
    }).identity,
  withContinuationLock: (session, action) =>
    conversationService.withIdleSession(session.id, () => {
      if (getSession(session.id)?.adapterSessionId !== session.adapterSessionId)
        throw httpError(409, "Session continuation changed; refresh before switching profiles.");
      return action();
    }),
  prepareContinuation: (session, target) => prepareAmendedLibraryOverlay(session, target.id),
  beforeInput: (session, context, inputAuthority) => {
    assertDesktopWritable();
    if (session.externalClaudeBackground && !context && !liveTerminalSessions.has(session.id))
      throw httpError(409, "Resume this background attachment before sending a follow-up.");
    sessionStopFence.assertInputAllowed(session.id);
    if (!relocationRollbackAuthority.consume(session, inputAuthority))
      assertSessionInputAllowed(session.id);
    if (context) workspaceMutationFence.assertInputAllowed(context.path);
  },
  defaultProvider: providersByInstanceId.get("claude-sdk")!,
  providersByInstanceId,
  bindingStore: providerBindingStore,
  // Route to instances created AFTER boot (via the CRUD routes): re-query the DB
  // so a just-created row is found, then build+cache+subscribe its provider — no
  // daemon restart needed for a new profile to become routable.
  lookupProviderInstance: (instanceId) => {
    const instance = getProviderInstance(db, instanceId);
    return instance && isSupportedProviderInstance(instance) ? instance : undefined;
  },
  buildProvider: buildProviderForInstance,
});

// Owns the relocation runtime's mutable per-operation state
// (relocationTargetRuntimes/relocationRuntimeStarted) behind one shared
// registry instance — see sessions/relocation-runtime-registry.ts.
const relocationRuntimeRegistry = createRelocationRuntimeRegistry({
  db,
  hostId,
  now,
  stableId,
  listContexts,
  isSupportedProviderInstance,
  getStoredSession,
  liveTerminalSessions,
  updateSessionAdapterSessionId,
  waitForAdapterSessionId,
  providerService,
  prepareRuntime: (session, instance) => prepareAmendedLibraryOverlay(session, instance.id),
  awaitNativeReadiness: async (session, signal) => {
    const provider = providerService.providerFor(session);
    if (!provider.discoverCatalog) return;
    const binding = getProviderSessionBinding(db, session.id);
    if (!binding) throw new Error("Relocated native binding is unavailable.");
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    let rejectOnAbort: (() => void) | undefined;
    try {
      await Promise.race([
        provider.discoverCatalog(binding),
        new Promise<never>((_resolve, reject) => {
          rejectOnAbort = () =>
            reject(
              new Error(
                "Relocated native readiness is unconfirmed; the existing launch remains fenced.",
              ),
            );
          if (timeout.aborted) rejectOnAbort();
          else timeout.addEventListener("abort", rejectOnAbort, { once: true });
        }),
      ]);
    } finally {
      if (rejectOnAbort) timeout.removeEventListener("abort", rejectOnAbort);
    }
  },
});
const {
  sourceRelocationContext,
  sourceRelocationInstance,
  targetRelocationRuntime,
  endpointRelocationContext,
  endpointRelocationInstance,
  relocationContextRecord,
  resolveRelocationTarget,
  adapterSessionTransport,
  activateRelocatedProvider,
  relocationTargetPath,
  getTargetRuntime: getRelocationTargetRuntime,
  setTargetRuntime: setRelocationTargetRuntime,
} = relocationRuntimeRegistry;

const codexSessionCheckpointRelocator = createCodexSessionCheckpointRelocator({
  artifactRoot: join(dataDir, "session-relocations", "codex"),
  sourceHarness: (context) => {
    const harness = codexRelocationHarnessForInstance(
      sourceRelocationInstance(context),
      sourceRelocationContext(context).path,
    );
    const sqliteHome = sessionLibraryOverlayRuntime(dataDir, context.session)?.processEnv
      ?.CODEX_SQLITE_HOME;
    return sqliteHome
      ? { ...harness, environment: { ...harness.environment, CODEX_SQLITE_HOME: sqliteHome } }
      : harness;
  },
  targetHarness: (context) =>
    codexRelocationHarnessForInstance(
      targetRelocationRuntime(context).instance,
      targetRelocationRuntime(context).context.path,
    ),
  normalizedHistory: async (context) =>
    (await retainedEvents(context.session.id)).flatMap((event) => {
      if (
        event.type !== "message_chunk" ||
        (event.role !== "user" && event.role !== "assistant") ||
        !event.text.trim()
      ) {
        return [];
      }
      return [{ role: event.role, text: event.text, timestamp: event.timestamp }];
    }),
  quiesceSource: async (context) => {
    providerService.interrupt(context.session);
    await providerService.stop(context.session);
    await drainRuntimeEvents();
  },
  resumeSource: async (context) => {
    await prepareAmendedLibraryOverlay(context.session, sourceRelocationInstance(context).id);
    await relocationRollbackAuthority.run(context, (authority) =>
      providerService.start(
        context.session,
        sourceRelocationContext(context),
        {
          runtimeAdapter: context.session.runtimeAdapter,
          prompt: "",
          mode: "real",
          launchOptions: context.session.launchOptions,
          providerInstanceId: sourceRelocationInstance(context).id,
        },
        undefined,
        authority,
      ),
    );
  },
});

const claudeSessionCheckpointRelocator = createClaudeSessionRelocator({
  stagingRoot: join(dataDir, "session-relocations", "claude"),
  contextFor: endpointRelocationContext,
  historyForSession: retainedEvents,
  sourceVersions: localClaudeRelocationVersions,
  targetVersions: (endpointHostId) =>
    endpointHostId === hostId ? localClaudeRelocationVersions() : undefined,
  transportFor: (context, endpointHostId) => {
    const transport = endpointRelocationInstance(context, endpointHostId)?.transport;
    if (transport !== "claude-sdk" && transport !== "claude-pty") {
      throw new Error("Claude relocation endpoint has no compatible local transport.");
    }
    return transport;
  },
  activateTarget: async (context, activation) => {
    if (activation.continuityMode === "exact") {
      if (!activation.sessionStore) {
        throw new Error("Claude exact relocation has no portable SessionStore.");
      }
      const runtime = targetRelocationRuntime(context);
      if (runtime.instance.transport === "claude-pty") {
        await materializeClaudePtySession({
          store: activation.sessionStore,
          sessionId: activation.adapterSessionId,
          cwd: runtime.context.path,
          configDir: prepareClaudeRuntime({
            instance: runtime.instance,
            cwd: runtime.context.path,
            localHostId: hostId,
          }).identity.configDirectory,
        });
      } else {
        await relocatedClaudeSessionStores.save(context.session.id, activation.sessionStore);
      }
      const adapterSessionId = await activateRelocatedProvider(
        context,
        "",
        activation.adapterSessionId,
        runtime.instance.transport === "claude-pty",
      );
      return { adapterSessionId };
    }
    return {
      adapterSessionId: await activateRelocatedProvider(context, activation.replayPrompt ?? ""),
    };
  },
  quiesceSource: async (context) => {
    const sourceInstance = sourceRelocationInstance(context);
    if (sourceInstance.transport !== "claude-pty") {
      providerService.interrupt(context.session);
      await providerService.stop(context.session);
      return;
    }
    const sourceContext = sourceRelocationContext(context);
    await quiesceClaudePtySession({
      history: async () => {
        // Awaited: the history this returns must include what the ingest just
        // wrote, or the quiesce decides on a stale view.
        await ingestKnownClaudeRuntimeFiles();
        return retainedEvents(context.session.id);
      },
      interrupt: () => providerService.interrupt(context.session),
      stop: () => providerService.stop(context.session),
      waitForTranscriptStable: async () => {
        if (!context.session.adapterSessionId) return;
        await waitForLocalClaudeTranscriptStable(context.session.adapterSessionId, sourceContext);
      },
      interruptionReceipt: async () => {
        if (!context.session.adapterSessionId) return undefined;
        return latestLocalClaudeInterruptionReceipt(
          context.session.adapterSessionId,
          sourceContext,
        );
      },
    });
  },
  resumeSource: async (context) => {
    await relocationRollbackAuthority.run(context, (authority) =>
      providerService.resume(
        context.session,
        sourceRelocationContext(context),
        sourceRelocationInstance(context).id,
        authority,
      ),
    );
  },
});

const localSessionCheckpointRelocator = createRoutedSessionCheckpointRelocator({
  transportFor: (context) => {
    const target = getRelocationTargetRuntime(context.operation.id)?.target;
    return context.operation.targetHostId === hostId && target
      ? target.transport
      : adapterSessionTransport(context);
  },
  codex: codexSessionCheckpointRelocator,
  claude: claudeSessionCheckpointRelocator,
});

const conversationRelocation = createConversationRelocation({
  db,
  client: daemonDatabase.client,
  dataDir,
  localHostId: hostId,
  contentStore,
  grants: workspaceTransferService,
  listHosts,
  signedRequestHeaders,
  sourceWorkspace: (context) => sourceRelocationContext(context).path,
  beforeExport: drainRuntimeEvents,
  afterImport: (sessionId) => {
    runtimeEventBuffer.invalidate(sessionId);
    conversationService.adoptRelocatedSession(sessionId);
  },
});
const providerRelocationTargetService = createProviderRelocationTargetService({
  conversation: conversationRelocation,
  targetFingerprint: (target) => {
    const instance = target.providerInstanceId
      ? getProviderInstance(db, target.providerInstanceId)
      : undefined;
    if (!instance) throw new Error("Relocation target provider is unavailable.");
    return JSON.stringify([
      instance.transport,
      instance.kind,
      instance.enabled,
      providerInstanceConfigDigest(instance),
    ]);
  },
  localHostId: hostId,
  root: join(dataDir, "session-relocations", "provider-target"),
  now,
  adapterFor: (target) => {
    if (target.transport === "claude-sdk" || target.transport === "claude-pty") {
      return claudeSessionCheckpointRelocator;
    }
    return codexSessionCheckpointRelocator;
  },
  resolveTarget: resolveRelocationTarget,
  assertTargetPathApproved: (path) =>
    assertLocalPathApproved(path, "Relocated session workspace target"),
  workspaceStatus: workspaceTransferService.inspect,
  registerRuntime: ({ operation, session, target, workspacePath }) => {
    // `providerInstanceId` is optional; the scan this replaces matched nothing
    // when it was absent, so the explicit guard preserves that.
    const candidate = target.providerInstanceId
      ? getProviderInstance(db, target.providerInstanceId)
      : undefined;
    const instance =
      candidate &&
      candidate.transport === target.transport &&
      candidate.enabled &&
      candidate.kind === session.runtimeAdapter
        ? candidate
        : undefined;
    if (!instance || !isSupportedProviderInstance(instance)) {
      throw new Error("Resolved relocation provider is no longer enabled on the target.");
    }
    setRelocationTargetRuntime(operation.id, {
      target,
      instance,
      context: relocationContextRecord(operation.id, session, workspacePath),
    });
  },
  prepareOwnership: ({ operation, session, workspacePath }) => {
    const runtime = targetRelocationRuntime({
      operation,
      session,
      signal: new AbortController().signal,
    });
    const context = relocationContextRecord(operation.id, session, workspacePath);
    persistContext(context);
    runtime.context = context;
    const existing = getStoredSession(db, session.id);
    const existingPlacement = existing ? sessionPlacement(existing) : undefined;
    if (
      existingPlacement &&
      (existingPlacement.epoch > operation.targetPlacementEpoch ||
        (existingPlacement.epoch === operation.targetPlacementEpoch &&
          existingPlacement.ownerHostId !== hostId))
    ) {
      throw new Error("Target session has a newer or conflicting placement epoch.");
    }
    const contextSnapshot = {
      ...(session.contextSnapshot ?? {
        contextId: context.id,
        label: context.label,
        path: context.path,
        type: context.type,
      }),
      contextId: context.id,
      label: context.label,
      path: context.path,
      type: context.type,
      repoRoot: context.repo?.root,
      repoRemote: context.repo?.remote,
      branch: context.repo?.branch,
      removedAt: undefined,
      workspaceCopies: appendSessionWorkspaceCopy(session.contextSnapshot?.workspaceCopies, {
        contextId: context.id,
        hostId: context.hostId,
        path: context.path,
        type: context.type,
        managedBy: context.managedBy,
        ownerSessionId: context.ownerSessionId,
        createdFromContextId: context.createdFromContextId,
        createdAt: context.createdAt,
      }),
    };
    const relocated: SessionRecord = {
      ...session,
      hostId,
      placement: { ownerHostId: hostId, epoch: operation.targetPlacementEpoch },
      contextId: context.id,
      contextSnapshot,
      transport: runtime.instance.transport,
      status:
        existingPlacement?.ownerHostId === hostId &&
        existingPlacement.epoch === operation.targetPlacementEpoch
          ? existing!.status
          : "stopped",
      adapterSessionId:
        existingPlacement?.ownerHostId === hostId &&
        existingPlacement.epoch === operation.targetPlacementEpoch
          ? existing!.adapterSessionId
          : undefined,
      runtimeAttachment: undefined,
      stoppedAt: existing?.stoppedAt ?? now(),
      updatedAt: now(),
    };
    if (!existing) {
      insertSessionIntoStore(db, relocated);
    } else {
      db.prepare(
        `
          UPDATE sessions
          SET host_id = ?, placement_owner_host_id = ?, placement_epoch = ?,
              context_id = ?, runtime_adapter = ?, status = ?, title = ?, prompt = ?,
              context_mode = ?, context_package_id = ?, launch_options_json = ?,
              adapter_session_id = ?, context_snapshot_json = ?, stopped_at = ?, updated_at = ?
          WHERE id = ? AND placement_epoch <= ?
        `,
      ).run(
        relocated.hostId,
        relocated.placement!.ownerHostId,
        relocated.placement!.epoch,
        relocated.contextId,
        relocated.runtimeAdapter,
        relocated.status,
        relocated.title,
        relocated.prompt,
        relocated.contextMode ?? null,
        relocated.contextPackageId ?? null,
        relocated.launchOptions ? JSON.stringify(relocated.launchOptions) : null,
        relocated.adapterSessionId ?? null,
        JSON.stringify(relocated.contextSnapshot),
        relocated.stoppedAt ?? null,
        relocated.updatedAt,
        relocated.id,
        operation.targetPlacementEpoch,
      );
    }
    const stored = getStoredSession(db, session.id);
    const storedPlacement = stored ? sessionPlacement(stored) : undefined;
    if (
      !stored ||
      stored.hostId !== hostId ||
      storedPlacement?.ownerHostId !== hostId ||
      storedPlacement.epoch !== operation.targetPlacementEpoch
    ) {
      throw new Error("Target session ownership compare-and-swap did not hold.");
    }
  },
  finalizeOwnership: async ({ operation, session, target: _target, adapterSessionId }) => {
    if (!adapterSessionId) throw new Error("Target provider activation returned no session id.");
    const targetSession = getStoredSession(db, session.id);
    if (!targetSession) throw new Error("Relocated target session is unavailable.");
    const placement = sessionPlacement(targetSession);
    if (placement.ownerHostId !== hostId || placement.epoch !== operation.targetPlacementEpoch) {
      throw new Error("Target provider activation lost its placement fence.");
    }
    updateSessionAdapterSessionId(targetSession.id, adapterSessionId);
    await activateRelocatedProvider(
      { operation, session, signal: new AbortController().signal },
      "",
      adapterSessionId,
    );
    const current = getStoredSession(db, targetSession.id);
    if (current) {
      eventBus.emit("delta", {
        kind: "session_status",
        session: sessionReadModel.decorateSession(current),
      } satisfies SseDelta);
    }
  },
});

await providerRelocationTargetService.recoverReservations();

const remoteSessionCheckpointRelocator = createRemoteSessionCheckpointRelocator({
  conversation: conversationRelocation,
  local: localSessionCheckpointRelocator,
  listHosts,
  fetchSignedJson,
  targetFor: (context) => providerInstanceDescriptor(sourceRelocationInstance(context)),
  targetWorkspacePathFor: relocationTargetPath,
  sourceContextFor: sourceRelocationContext,
});

const sessionWorkspaceRelocator = createConcreteSessionWorkspaceRelocator({
  localHostId: hostId,
  contentStore,
  service: workspaceTransferService,
  temporaryRoot: join(dataDir, "session-workspace-capsules"),
  listHosts,
  fetchSignedJson,
  localSourceBaseUrl: () =>
    `http://${bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost}:${port}`,
  resolveSourceContext: (contextId) => {
    const context = listContexts().find(
      (candidate) => candidate.id === contextId && candidate.hostId === hostId,
    );
    if (!context) throw new Error("Session source filesystem context is unavailable.");
    return context;
  },
  resolveTargetPath: (context) => context.path,
  gitPath: commandPath("git") || "git",
  githubCliPath: commandPath("gh") || "gh",
});

const sessionRelocationController = createSessionRelocationController({
  db,
  localHostId: hostId,
  now,
  getSession: (sessionId) => getStoredSession(db, sessionId),
  targetHostExists: (targetHostId) =>
    targetHostId !== hostId && listHosts().some((host) => host.id === targetHostId),
  checkpoint: remoteSessionCheckpointRelocator,
  workspace: sessionWorkspaceRelocator,
  emitDelta: (delta) => eventBus.emit("delta", delta),
});

// Validated write path for the provider-instance catalog (POST/PATCH/DELETE).
// `onInvalidate` drops any cached provider after an edit/delete so the running
// registry rebuilds it from fresh config (edit) or stops resolving it (delete).
const providerInstanceCrud = createProviderInstanceCrud({
  normalizeClaudeConfig: normalizeClaudeProfileHome,
  db,
  hostId,
  now,
  onInvalidate: (instanceId) => {
    providerService.forgetProviderInstance(instanceId);
    claudeProfileStatus.invalidate(instanceId);
  },
  assertWritable: () => assertLocalWritable("Provider profile management"),
  assertCanChangeRuntime: (instanceId) => {
    if (providerRelocationTargetService.isProviderReserved(instanceId))
      throw httpError(
        409,
        "A staged relocation reserves this provider profile. Complete or roll back the move before editing its runtime configuration.",
      );
    if (
      listProviderSessionBindings(db).some((binding) => binding.providerInstanceId === instanceId)
    )
      throw httpError(
        409,
        "Existing sessions are bound to this provider profile. Create another profile to change its transport, account or runtime configuration.",
      );
  },
});

const claudeProfileStatus = createClaudeProfileStatusService({
  hostId,
  now: Date.now,
  readProfile: (id) => getProviderInstance(db, id),
  resolve: createClaudeProfileObservationHost({
    hostId,
    defaultCwd: process.cwd(),
    getContext: (id) => listContexts().find((context) => context.id === id),
    authorizeContext: (path) => assertLocalPathApproved(path, "Claude account checks"),
  }),
  probe: createClaudeProfileProbe(),
  assertCanCheck: () => assertLocalWritable("Claude profile account checks"),
});
const providerProfilesHttp = createProviderProfilesHttp({
  hostId,
  catalog: providerInstanceCrud,
  status: claudeProfileStatus,
  findHost: (id) => listHosts().find((host) => host.id === id),
  assertHostWritable,
  fetchRemote: (host, path, init) => {
    const target = `${host.address}${path}`;
    return fetch(target, {
      ...init,
      headers: signedRequestHeaders(target, init),
      signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(init.signal ? [init.signal] : [])]),
    });
  },
});

/**
 * Both lookups are keyed point reads, not scan-then-find.
 *
 * This runs once per ingested usage event, and each `list...().find()` it used
 * to do read every row of its table and decode every row's JSON payload in
 * order to keep one. Small tables, but the cost is per event: the usage
 * backfill walks ~72k of them, and the hot path calls this on every usage event
 * a provider emits.
 */
function reportingModelForRuntimeEvent(sessionId: string) {
  const binding = getProviderSessionBinding(db, sessionId);
  const reportedModel = binding?.runtimePayload?.reportedModel;
  if (typeof reportedModel === "string" && reportedModel.trim()) return reportedModel.trim();

  const instance = binding ? getProviderInstance(db, binding.providerInstanceId) : undefined;
  const configuredModel = instance?.config.model;
  return typeof configuredModel === "string" && configuredModel.trim()
    ? configuredModel.trim()
    : undefined;
}

// Provider facts are coalesced before the serialized ingestion queue. The worker
// commits the canonical event and immediate durable views together; only then
// does ingestion publish deltas or deliver live actions to committed consumers.
let shuttingDown = false;
const runtimeEventIngest = createSerialQueue({
  onError: (error) => console.error("Runtime event ingest failed.", error),
});

const committedRuntimeEvents = createCommittedRuntimeEvents();
const enqueueRuntimeEvent = createAwaitedRuntimeEventIngress({
  queue: runtimeEventIngest,
  activeTurn: (id) => conversationActiveTurn(db, id),
  ingest: ingestRuntimeEvent,
});
const runtimeEventCoalescer = createRuntimeEventCoalescer({
  ...(runtimeBenchmark
    ? { windowMs: runtimeBenchmark.config.windowMs, byteCap: runtimeBenchmark.config.byteCap }
    : {}),
  emit: (event) => {
    runtimeBenchmark?.enqueued(event);
    return enqueueRuntimeEvent(event);
  },
});
async function drainRuntimeEvents() {
  await runtimeEventCoalescer.drain();
  await runtimeEventIngest.drain();
}

const localReview = new LocalReviewService();
const sourceControl = new SourceControlService();
function reviewContext(sessionId: string) {
  const session = getSession(sessionId);
  if (!session) throw httpError(404, "Session not found.");
  const context = listContexts().find((candidate) => candidate.id === session.contextId);
  if (!context) throw httpError(404, "Session workspace is unavailable.");
  return { repositoryPath: context.path, remoteUrl: context.repo?.remote };
}
async function captureReviewCheckpoint(
  session: SessionRecord,
  submission: import("@agent-canvas/shared").ConversationSubmission,
  phase: "before" | "after",
) {
  try {
    const context = reviewContext(session.id);
    const existing = await localReview.listCheckpoints(context.repositoryPath, session.id);
    if (
      existing.some(
        (checkpoint) => checkpoint.turnId === submission.id && checkpoint.phase === phase,
      )
    )
      return;
    await localReview.checkpoint({
      ...context,
      sessionId: session.id,
      turnId: submission.id,
      phase,
    });
  } catch (error) {
    // Non-Git workspaces remain valid coding sessions. The missing checkpoint is
    // explicit in history and cannot be selected for restoration.
    await recordEvent(session.id, "progress", `Turn ${phase} checkpoint unavailable.`, {
      level: "warning",
      body: error instanceof Error ? error.message : String(error),
    });
  }
}
const reviewHttp = createCodeReviewHttpHandler({
  review: localReview,
  sourceControl,
  viewedFiles: new SourceControlViewStore(join(dataDir, "review-viewed-files")),
  resolveContext: reviewContext,
  associatePullRequest: async (sessionId, pullRequest) => {
    await daemonDatabase.client.call("link_source_control_pull_request", {
      sessionId,
      pullRequest,
    });
    if (pullRequest.repository.kind === "github") {
      enqueuePullRequestCandidate(db, {
        sessionId,
        githubHost: pullRequest.repository.host,
        repositoryFullName: pullRequest.repository.repository,
        pullRequestNumber: pullRequest.number,
        pullRequestUrl: pullRequest.url,
        attribution: "confirmed",
        evidenceSource: "github_url",
        observedAt: new Date().toISOString(),
      });
      void pullRequestService.reconcileNow();
    }
  },
  assertOwnership: (id, mutation) => {
    const session = getSession(id);
    if (!session) throw httpError(404, "Session not found.");
    if (
      session.placement &&
      (session.placement.ownerHostId !== hostId ||
        session.placement.conflictingOwnerHostIds?.length)
    )
      throw httpError(409, "Session is owned by another host or has conflicting placement.");
    if (mutation) {
      assertLocalWritable("Code review");
      if (getActiveSessionRelocation(db, id))
        throw httpError(409, "Session relocation is in progress.");
    }
  },
  withLifecycleLock: (id, action) =>
    workspaceMutationFence.run(reviewContext(id).repositoryPath, action),
  withIdleGitMutation: (id, action) =>
    conversationService.withIdleSession(id, () =>
      workspaceMutationFence.run(reviewContext(id).repositoryPath, async () => {
        const current = getSession(id);
        if (!current) throw httpError(404, "Session not found.");
        const structured = ["codex-app-server", "claude-sdk", "opencode-sdk"].includes(
          current.transport ?? "",
        );
        if (
          (!structured && !["finished", "stopped", "failed"].includes(current.status)) ||
          ["starting", "stopping", "created", "archived"].includes(current.status) ||
          liveTerminalSessions.has(id) ||
          conversationHasActiveChildWork(db, id)
        )
          throw httpError(
            409,
            "Wait for all session and child work to finish before changing Git staging or committing.",
          );
        const canonical = await realpath(reviewContext(id).repositoryPath);
        const contexts = listContexts();
        for (const other of listSessions()) {
          if (other.id === id) continue;
          const context = contexts.find((candidate) => candidate.id === other.contextId);
          if (!context || (await realpath(context.path).catch(() => context.path)) !== canonical)
            continue;
          if (
            ["starting", "running", "needs_attention", "stopping"].includes(other.status) ||
            liveTerminalSessions.has(other.id) ||
            conversationActiveTurn(db, other.id) ||
            conversationHasActiveChildWork(db, other.id) ||
            getActiveSessionRelocation(db, other.id)
          )
            throw httpError(
              409,
              "Another live session owns this workspace. Finish or stop its work before changing Git staging or committing.",
            );
        }
        if (getActiveSessionRelocation(db, id))
          throw httpError(409, "Session relocation is in progress.");
        return action();
      }),
    ),
  assertExclusive: async (id, path) => {
    const session = getSession(id);
    if (
      !session ||
      !["finished", "stopped", "failed"].includes(session.status) ||
      conversationActiveTurn(db, id) ||
      liveTerminalSessions.has(id)
    )
      throw httpError(
        409,
        "Stop the session and wait for its active work before changing the worktree.",
      );
    if (listPendingConversationSubmissions(db, id).length > 0)
      throw httpError(409, "Resolve queued or uncertain prompts before changing the worktree.");
    if (conversationOperations(db, id).some((operation) => operation.state !== "confirmed"))
      throw httpError(
        409,
        "Resolve uncertain conversation operations before changing the worktree.",
      );
    const canonical = await realpath(path);
    const contexts = listContexts();
    for (const other of listSessions()) {
      if (other.id === id || other.status === "archived") continue;
      const context = contexts.find((candidate) => candidate.id === other.contextId);
      if (context && (await realpath(context.path).catch(() => context.path)) === canonical)
        throw httpError(409, "Another session shares this worktree.");
    }
    if (getActiveSessionRelocation(db, id))
      throw httpError(409, "Session relocation is in progress.");
  },
  resolveCloneDestination: async (_id, destination) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/u.test(destination))
      throw httpError(
        400,
        "Use a workspace name containing letters, numbers, dots, dashes or underscores.",
      );
    const directory = join(dataDir, "workspaces");
    mkdirSync(directory, { recursive: true });
    return join(directory, destination);
  },
  handleRemote: async (request, response, url, id) => {
    if (getSession(id)) return false;
    const remoteHost = await remoteHostForSession(id);
    if (!remoteHost) throw httpError(404, "Session not found.");
    assertHostProtocol(remoteHost, "coding.review.v1");
    const method = request.method ?? "GET";
    if (method !== "GET") assertHostWritable(remoteHost, "Code review");
    const body =
      method === "GET"
        ? undefined
        : new Uint8Array(await readBoundedRawBody(request, REQUEST_BODY_LIMIT_BYTES));
    const target = `${remoteHost.address}${url.pathname}${url.search}`;
    const init: RequestInit = { method, body, headers: { "content-type": "application/json" } };
    const result = await fetch(target, {
      ...init,
      headers: signedRequestHeaders(target, init),
      signal: AbortSignal.timeout(60_000),
    });
    response.statusCode = result.status;
    response.setHeader("content-type", result.headers.get("content-type") ?? "application/json");
    response.setHeader("cache-control", "no-store");
    response.end(Buffer.from(await result.arrayBuffer()));
    return true;
  },
});

async function searchRepositoryPullRequests(contextId: string, query: string) {
  const found = listContexts().find((context) => context.id === contextId);
  if (!found) throw httpError(404, "Workspace not found.");
  const context = { repositoryPath: found.path, remoteUrl: found.repo?.remote };
  let remoteUrl = context.remoteUrl;
  if (!remoteUrl) {
    const process = Bun.spawn(
      ["git", "-C", context.repositoryPath, "remote", "get-url", "origin"],
      { stdout: "pipe", stderr: "ignore" },
    );
    remoteUrl = (await new Response(process.stdout).text()).trim();
    if ((await process.exited) !== 0) return [];
  }
  const repository = sourceControl.resolveRemote(remoteUrl);
  if (!repository) return [];
  const needle = query.replace(/^#/u, "").trim().toLowerCase();
  const items = /^\d+$/u.test(needle)
    ? [(await sourceControl.getPullRequest(repository, Number(needle))).pullRequest]
    : (await sourceControl.listPullRequests(repository)).items.filter((pr) =>
        `${pr.number} ${pr.title}`.toLowerCase().includes(needle),
      );
  return items.slice(0, 40).map((pr) => ({
    id: `pr:${repository.host}:${repository.repository}:${pr.number}`,
    kind: "pull_request" as const,
    label: `#${pr.number} ${pr.title}`,
    url: pr.url,
    revision: pr.headSha,
    text: pr.body.slice(0, 8000),
  }));
}

const conversationService = createConversationService({
  reader: historyReader.client,
  retainedDiagnostics: (instanceId) => retainedProviderDiagnostics(db, instanceId),
  db,
  client: daemonDatabase.client,
  dataDir,
  getSession,
  getContext: (id) => listContexts().find((context) => context.id === id),
  providers: () => providerService,
  assertWritable: assertLocalWritable,
  assertInputAllowed: assertSessionInputAllowed,
  emit: createAwaitedRuntimeEventIngress({
    queue: runtimeEventIngest,
    beforeSubmit: (id) => runtimeEventCoalescer.flush(id),
    activeTurn: (id) => conversationActiveTurn(db, id),
    ingest: ingestRuntimeEvent,
  }),
  orderedAdmission: (id) => !!readMaestro(db, "maestro_conversations", id),
  preferHumanAdmission: (id) => !!readMaestro(db, "maestro_conversations", id),
  defaultProvenance: (id) =>
    readMaestro(db, "maestro_conversations", id) ? { kind: "human_text" } : undefined,
  assertNewAdmission: (id) => {
    const c = readMaestro<import("@agent-canvas/shared").MaestroConversation>(
      db,
      "maestro_conversations",
      id,
    );
    if (c && c.state !== "active")
      throw httpError(
        409,
        "This Maestro chat is draining accepted input. Send new messages to the active chat.",
      );
  },
  preserveQueuedOnInterrupt: (id) => !!readMaestro(db, "maestro_conversations", id),
  beforeDispatch: async (id) => {
    if (readMaestro(db, "maestro_conversations", id)) await maestroService?.ensureRuntime(id);
  },
  beforeInterrupt: async (id) => {
    if (readMaestro(db, "maestro_conversations", id)) await maestroService?.interrupt(id);
  },
  beforeTurn: async (session, submission) => {
    if (readMaestro(db, "maestro_conversations", session.id))
      return maestroService ? maestroService.beforeTurn(session, submission) : false;
    await captureReviewCheckpoint(session, submission, "before");
    return true;
  },
  afterTurn: (session, submission) => captureReviewCheckpoint(session, submission, "after"),
  searchPullRequests: (session, query) => searchRepositoryPullRequests(session.contextId, query),
});
await conversationService.recover();
automationExecution = createAutomationExecution({
  db,
  store: automationStore,
  hostId,
  contexts: listContexts,
  instances: () => listProviderInstances(db),
  session: (id) => {
    const session = getSession(id);
    if (!session) throw httpError(404, "Automation conversation is missing.");
    return session;
  },
  binding: (id) => providerService.getBinding(id),
  conversation: conversationService,
  launches: sessionLaunchManager,
  cleanup: workspaceCleanupManager,
  assertWritable: assertLocalWritable,
  assertPathApproved: assertLocalPathApproved,
  resume: async (id) => {
    const session = getSession(id);
    if (!session) throw httpError(404, "Automation conversation is missing.");
    const context = listContexts().find((candidate) => candidate.id === session.contextId);
    if (!context) throw httpError(409, "Automation workspace is missing.");
    await prepareAmendedLibraryOverlay(session);
    await sessionStopFence.resumeGuard(session.id);
    const binding = await providerService.resume(session, context);
    const provider = providerService.providerFor(session);
    if (!provider.discoverCatalog)
      throw httpError(409, "Heartbeat provider cannot confirm readiness.");
    let readinessTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        provider.discoverCatalog(binding),
        new Promise<never>((_, reject) => {
          readinessTimeout = setTimeout(
            () =>
              reject(httpError(409, "Heartbeat provider did not become ready within 60 seconds.")),
            60_000,
          );
          readinessTimeout.unref();
        }),
      ]);
    } finally {
      if (readinessTimeout) clearTimeout(readinessTimeout);
    }
  },
  stop: stopSession,
});
automationService = createAutomationService({
  store: automationStore,
  hostId,
  execution: {
    ...automationExecution,
    notify: async (run) => {
      attentionActions.persistAttention({
        id: stableId(
          run.sessionId &&
            (run.state === "failed" ||
              (run.state === "completed" && run.result?.outcome !== "needs_attention"))
            ? `attention:${run.sessionId}:${run.state === "failed" ? "failed" : "review_ready"}`
            : `automation:${run.id}`,
        ),
        hostId,
        sessionId: run.sessionId,
        type:
          run.state === "failed"
            ? "failed"
            : run.state === "needs_attention" || run.result?.outcome === "needs_attention"
              ? "blocked"
              : "review_ready",
        severity: run.state === "failed" || run.state === "needs_attention" ? "high" : "normal",
        title: run.definition.name,
        body: run.result?.summary ?? run.reason ?? "Automation completed.",
        suggestedActions: ["Open automation run history"],
        createdAt: now(),
        state: "open",
      });
    },
  },
  now,
});
void cleanupConversationAttachments(db, daemonDatabase.client, dataDir).catch((error) =>
  console.error("Conversation attachment cleanup failed.", error),
);
const conversationAttachmentCleanup = setInterval(
  () => {
    void cleanupConversationAttachments(db, daemonDatabase.client, dataDir).catch((error) =>
      console.error("Conversation attachment cleanup failed.", error),
    );
  },
  60 * 60 * 1000,
);
conversationAttachmentCleanup.unref();
const claudeSubscriptions = new ClaudeSubscriptionsService({
  hostId,
  directory: join(dataDir, "providers", "claude-subscriptions"),
  store: new NativeClaudeCredentialStore({
    hostId,
    configDirectory: process.env.CLAUDE_CONFIG_DIR,
  }),
  provider: createClaudeSubscriptionProvider(),
  assertNativeRuntime: () => {
    assertLocalWritable("Claude subscription management");
    if (
      process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR ||
      [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
      ].some((key) => process.env[key])
    )
      throw new Error(
        "This daemon has a Claude authentication override. Remove it to manage the native subscription login.",
      );
  },
});
const claudeSubscriptionsHttp = createClaudeSubscriptionsHttp({
  hostId,
  service: claudeSubscriptions,
  findHost: (id) => listHosts().find((host) => host.id === id),
  assertWritable: () => assertLocalWritable("Claude subscription management"),
  assertHostWritable,
  fetchRemote: (host, path, init) => {
    const target = `${host.address}${path}`;
    return fetch(target, {
      ...init,
      headers: signedRequestHeaders(target, init),
      signal: AbortSignal.timeout(120_000),
    });
  },
});
async function refreshCodexRuntimeSessions() {
  const selected = codexRuntimes.selected();
  if (!selected) return [];
  const waiting: string[] = [];
  for (const session of listSessions().filter((item) => item.runtimeAdapter === "codex-cli")) {
    const binding = providerService.getBinding(session.id);
    const identity = binding?.runtimePayload?.codexRuntime as
      | import("@agent-canvas/shared").CodexRuntimeIdentity
      | undefined;
    const instance = binding && getProviderInstance(db, binding.providerInstanceId);
    if (
      !binding ||
      !instance ||
      instance.config.command ||
      instance.config.binPath ||
      identity?.generation === selected.generation ||
      ["stopped", "finished", "failed", "archived"].includes(session.status)
    )
      continue;
    if (instance.transport !== "codex-app-server" || !session.adapterSessionId) {
      waiting.push(session.id);
      continue;
    }
    try {
      await conversationService.withIdleSession(session.id, async () => {
        const current = getSession(session.id);
        if (
          !current ||
          current.adapterSessionId !== session.adapterSessionId ||
          getActiveSessionRelocation(db, session.id)
        )
          throw new Error("Session lifecycle changed.");
        sessionStopFence.assertInputAllowed(session.id);
        const provider = providerService.providerFor(current);
        if (!(provider instanceof CodexAppServerProvider))
          throw new Error("Unknown runtime ownership.");
        await provider.assertRuntimeRefreshable(binding);
        sessionStopFence.assertInputAllowed(session.id);
        const latest = getSession(session.id);
        const latestInstance = getProviderInstance(db, instance.id);
        if (
          !latest ||
          latest.adapterSessionId !== current.adapterSessionId ||
          latest.contextId !== current.contextId ||
          latest.placement?.epoch !== current.placement?.epoch ||
          latest.status !== current.status ||
          getActiveSessionRelocation(db, session.id) ||
          JSON.stringify(latestInstance?.config) !== JSON.stringify(instance.config)
        )
          throw new Error("Session ownership changed before refresh.");
        const context = listContexts().find((item) => item.id === current.contextId);
        if (!context) throw new Error("The chat workspace is unavailable.");
        assertDesktopWritable();
        assertSessionInputAllowed(session.id);
        workspaceMutationFence.assertInputAllowed(context.path);
        await providerService.stop(current);
        const resumed = await providerService.resume(current, context);
        if (resumed.adapterSessionId && resumed.adapterSessionId !== current.adapterSessionId)
          throw new Error("Codex returned a different native thread identity.");
        await provider.discoverCatalog!(resumed);
      });
    } catch {
      waiting.push(session.id);
    }
  }
  return waiting;
}
const codexRuntimeHttp = createCodexRuntimeHttp({
  hostId,
  service: codexRuntimes,
  findHost: (id) => listHosts().find((host) => host.id === id),
  assertWritable: () => assertLocalWritable("Codex runtime management"),
  assertHostWritable,
  fetchRemote: (host, path, init) => {
    const target = `${host.address}${path}`;
    return fetch(target, {
      ...init,
      headers: signedRequestHeaders(target, init),
      signal: AbortSignal.timeout(15000),
    });
  },
});
codexRuntimes.schedule();
const conversationPreparationHttp = createConversationPreparationHttpHandler({
  searchPullRequests: async (contextId, query) => ({
    contexts: await searchRepositoryPullRequests(contextId, query),
  }),
  service: conversationService,
  localHostId: hostId,
  getContext: (id) => listContexts().find((context) => context.id === id),
  findHost: (id) => listHosts().find((host) => host.id === id),
  assertHostWritable,
  fetchRemote: (host, path, init) => {
    const target = `${host.address}${path}`;
    return fetch(target, {
      ...init,
      headers: signedRequestHeaders(target, init),
      signal: AbortSignal.timeout(60_000),
    });
  },
  catalog: async (instanceId, contextId) => {
    const instance = getProviderInstance(db, instanceId);
    if (!instance || !isSupportedProviderInstance(instance))
      throw httpError(404, "Provider instance is unavailable.");
    const context = contextId
      ? listContexts().find((candidate) => candidate.id === contextId)
      : undefined;
    if (!context)
      throw httpError(400, "Choose a workspace before discovering provider commands and models.");
    let provider = providersByInstanceId.get(instanceId);
    if (!provider) {
      provider = buildProviderForInstance(instance);
      providersByInstanceId.set(instanceId, provider);
    }
    if (provider.discoverWorkspaceCatalog) {
      try {
        return withRetainedProviderDiagnostics(
          await provider.discoverWorkspaceCatalog(context),
          retainedProviderDiagnostics(db, instanceId),
        );
      } catch (error) {
        await daemonDatabase.client.call("record_provider_lifecycle_failure", {
          instanceId,
          occurrenceId: randomUUID(),
          at: now(),
          operation: "catalog",
          name: error instanceof Error ? error.name : "ProviderError",
        });
        throw error;
      }
    }
    const structured = ["claude-sdk", "opencode-sdk", "codex-app-server"].includes(
      instance.transport,
    );
    return {
      models: [],
      skills: [],
      commands: [],
      configOptions: [],
      capabilities: {
        structuredInput: structured,
        attachments: false,
        modelSelection: false,
        planMode: false,
      },
      metadata: { discovery: "Available after the provider session starts." },
    };
  },
});
const conversationHttp = createConversationHttpHandler({
  service: conversationService,
  getSession,
  remoteHostForSession,
  assertHostWritable,
  fetchRemote: (host, path, init) => {
    const target = `${host.address}${path}`;
    return fetch(target, {
      ...init,
      headers: signedRequestHeaders(target, init),
      signal: AbortSignal.timeout(60_000),
    });
  },
});
const providerContinuationHttp = createProviderContinuationHttpHandler({
  getSession,
  getContext: (id) => listContexts().find((context) => context.id === id),
  listInstances: () => listProviderInstances(db),
  providers: () => providerService,
  assertWritable: () => assertLocalWritable("Provider continuation"),
  remoteHostForSession,
  assertHostWritable,
  fetchRemote: (host, path, init) => {
    const target = `${host.address}${path}`;
    return fetch(target, {
      ...init,
      headers: signedRequestHeaders(target, init),
      signal: init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(60_000)])
        : AbortSignal.timeout(60_000),
    });
  },
});

providerService.onEvent((event) => {
  if (!shuttingDown) runtimeEventCoalescer.push(event);
});

const claudeDiscovery = createClaudeSessionDiscovery({
  hostId,
  managedSessions: () =>
    listManagedClaudeDiscoverySessions(db, hostId, defaultClaudeDiscoveryProfile().configDir),
  emitObservation: (event) => {
    runtimeEventCoalescer.push(event);
  },
  ingestTranscript: ingestClaudeTranscript,
});
const claudeDiscoveryHttp = createClaudeDiscoveryHttpHandler({
  snapshot: claudeDiscovery.snapshot,
  refresh: async () => {
    await Promise.all([claudeDiscovery.refreshRegistry(), claudeDiscovery.refreshAgents()]);
  },
  assertWritable: () => assertLocalWritable("Bring a Claude session into Canvas"),
  adopt: async (discoveryId) => {
    await Promise.all([claudeDiscovery.refreshRegistry(), claudeDiscovery.refreshAgents()]);
    const snapshot = claudeDiscovery.snapshot();
    const discovered = snapshot.sessions.find((row) => row.id === discoveryId);
    const existing = discovered?.managedSessionId && getSession(discovered.managedSessionId);
    if (existing) return existing;
    const target = await validateClaudeDiscoveryAdoption(snapshot, discoveryId);
    assertLocalPathApproved(target.cwd, "Attach discovered Claude session");
    assertRuntimeAllowed(upsertHost(), "claude-code");
    const instance = listProviderInstances(db).find(
      (candidate) =>
        candidate.kind === "claude-code" &&
        candidate.transport === "claude-pty" &&
        candidate.enabled,
    );
    if (!instance)
      throw httpError(409, "Enable a Claude terminal provider before attaching this session.");
    const context = inferContext(target.cwd);
    persistContext(context);
    const timestamp = now();
    const session: SessionRecord = {
      id: randomUUID(),
      hostId,
      placement: { ownerHostId: hostId, epoch: 0 },
      contextId: context.id,
      contextSnapshot: sessionContextSnapshotFor(context),
      runtimeAdapter: "claude-code",
      status: "created",
      title: target.title.slice(0, 80),
      prompt: "",
      adapterSessionId: target.nativeSessionId,
      externalClaudeBackground: { backgroundId: target.backgroundId, configDir: target.configDir },
      disposition: "open",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    insertSessionIntoStore(db, session);
    ensureDefaultCanvas(db, canvasId, timestamp);
    createSessionCanvasNode({
      db,
      defaultCanvasId: canvasId,
      session,
      listCanvasNodes,
      emitCanvasDelta,
    });
    try {
      providerService.start(session, context, {
        contextId: context.id,
        runtimeAdapter: "claude-code",
        providerInstanceId: instance.id,
        prompt: "",
      });
    } catch (error) {
      await emitProviderFact(session.id, {
        type: "error",
        fatal: true,
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    emitCanvasDelta(canvasId);
    const result = getSession(session.id)!;
    eventBus.emit("delta", { kind: "session_status", session: result } satisfies SseDelta);
    return result;
  },
});

async function ingestRuntimeEvent(event: RuntimeEvent) {
  runtimeBenchmark?.ingest(event);
  const enriched = enrichConversationAnswerResolution(db, event);
  for (const chunk of runtimeEventChunks(enriched)) await ingestRuntimeEventPart(chunk);
}

function publishCommittedRuntimeEvent(
  committed: import("./sessions/runtime-event-commit").RuntimeEventCommit,
) {
  const boundedEvent = committed.event;
  const sequence = committed.sequence;
  publishRuntimeEventDeltas(committed, runtimeEventDeltaActions);
  if (committed.actionable) {
    committedRuntimeEvents.publish(boundedEvent);
    // Human approval receipts commit here without passing through provider ingress.
    // The durable inbox deduplicates a receipt also observed from native ingress.
    if (boundedEvent.type === "approval_resolved")
      void maestroService
        ?.observe(boundedEvent, sequence)
        .catch((error) => console.error("Maestro approval receipt observation failed.", error));
  }
}

async function ingestRuntimeEventPart(event: RuntimeEvent) {
  if (event.type === "usage")
    event = {
      ...event,
      usage: {
        ...event.usage,
        model: event.usage.model ?? reportingModelForRuntimeEvent(event.sessionId),
      },
    };
  const committed = await runtimeEventBuffer.commit(event);
  if (!committed.inserted) return;
  runtimeBenchmark?.committed(committed);
  publishCommittedRuntimeEvent(committed);
  if (!committed.actionable) return;
  const boundedEvent = committed.event;
  const sequence = committed.sequence;
  if (
    boundedEvent.providerKind === "claude-code" &&
    boundedEvent.type === "message_chunk" &&
    boundedEvent.role === "assistant"
  ) {
    const authenticationState = detectClaudeAuthenticationState(boundedEvent.text);
    if (authenticationState === "required")
      await applyClaudeAuthenticationState(boundedEvent.sessionId, "required");
    else if (claudeAuthenticationRecoverySessions.has(boundedEvent.sessionId))
      await applyClaudeAuthenticationState(boundedEvent.sessionId, "ready");
  }
  await agentSessionOrchestrationCapabilities.touchSession(boundedEvent.sessionId);
  if (boundedEvent.type === "error" && boundedEvent.fatal)
    await daemonDatabase.client.call("record_provider_lifecycle_failure", {
      instanceId: boundedEvent.providerInstanceId,
      occurrenceId: boundedEvent.eventId ?? `${boundedEvent.sessionId}:${sequence}`,
      at: boundedEvent.timestamp,
      operation: "runtime",
      name: "ProviderError",
    });
  await conversationService.observe(boundedEvent);
  await maestroService?.observe(boundedEvent, sequence);
  automationService?.observe(boundedEvent);
  handleCanvasRuntimeEvent(boundedEvent);
  if (
    committed.stateChanged &&
    committed.session &&
    ["finished", "failed", "stopped"].includes(committed.session.status)
  )
    finalizeCanvasNodeRuns(boundedEvent.sessionId);
  pullRequestService.observeRuntimeEvent(boundedEvent);
  try {
    await workflowAgentRuntimeRef.current?.observeRuntimeEvent(boundedEvent);
  } catch (error) {
    console.error("Workflow agent runtime-event projection failed.", error);
  }
}

pullRequestService.start();

const terminalAttachmentRecovery = createTerminalAttachmentRecovery({
  getSession,
  liveTerminalSessions,
  canRecover: (session) => {
    if (
      shuttingDown ||
      terminalBackendKind !== "rmux" ||
      session.externalClaudeBackground ||
      !["claude-code", "codex-cli"].includes(session.runtimeAdapter) ||
      (session.transport && !["claude-pty", "codex-pty"].includes(session.transport)) ||
      !["starting", "running", "needs_attention"].includes(session.status)
    )
      return false;
    try {
      sessionStopFence.assertInputAllowed(session.id);
      assertLocalWritable("Terminal recovery");
      assertTerminalAllowed(upsertHost(), "Terminal recovery");
      return true;
    } catch {
      return false;
    }
  },
  reattach: liveTerminalRecovery.recoverLiveTerminalSession,
});

function recoverLiveTerminalSessions() {
  liveTerminalRecovery.recoverLiveTerminalSessions();
}

/**
 * Structured providers do not keep their child connection across a daemon
 * restart. Native Codex thread ids are durable, so recreate only active
 * codex-app-server sessions before workflow recovery can try to inspect them.
 * Approval correlation remains provider-owned; the resumed connection must
 * re-emit any still-live provider request before the approval route can answer.
 */
function recoverStructuredProviderSessions() {
  recoverStructuredProviderSessionsFromStore({
    sessions: structuredStartupSessions,
    contexts: listContexts(),
    isMaestroSession: (sessionId) => Boolean(readMaestro(db, "maestro_conversations", sessionId)),
    getCurrentSession: (id) => {
      const session = getSession(id);
      return session
        ? { ...session, providerInstanceId: providerService.getBinding(id)?.providerInstanceId }
        : undefined;
    },
    resume: (session, context) => providerService.resume(session, context),
    reportError: (message, error) => console.error(message, error),
  });
}

async function snapshot(scope: "fleet" | "local" = "fleet"): Promise<SnapshotResponse> {
  return snapshotActions.snapshot(scope);
}

async function bootstrap(
  scope: "fleet" | "local" = "fleet",
  refresh = false,
): Promise<BootstrapResponse> {
  return scope === "local"
    ? bootstrapActions.localBootstrap()
    : refresh
      ? bootstrapActions.refreshFleetBootstrap()
      : bootstrapActions.fleetBootstrap();
}

async function cleanupContext(
  contextId: string,
  runtimeOptions?: import("./contexts/cleanup-actions").WorkspaceCleanupRuntimeOptions,
) {
  return contextCleanupActions.cleanupContext(contextId, runtimeOptions);
}

async function enqueueWorkspaceCleanup(
  request: import("@agent-canvas/shared").EnqueueWorkspaceCleanupRequest,
) {
  const ownerSession = request.ownerSessionId ? getSession(request.ownerSessionId) : undefined;
  const ownerHostId = ownerSession ? sessionPlacement(ownerSession).ownerHostId : undefined;
  if (request.ownerSessionId && (!ownerSession || ownerHostId !== hostId)) {
    const remote =
      (ownerHostId ? listHosts().find((candidate) => candidate.id === ownerHostId) : undefined) ??
      (await remoteHostForSession(request.ownerSessionId));
    if (!remote) throw httpError(404, `Unknown session: ${request.ownerSessionId}`);
    const response = await fetchSignedJson<
      import("@agent-canvas/shared").WorkspaceCleanupOperationResponse
    >(remote, `${remote.address}/api/context-cleanups`, 30_000, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    return response.operation;
  }
  return workspaceCleanupManager.enqueue(request.idempotencyKey, request.contextId, request);
}

async function projectSessionWorkspaceCopyRemoval(
  sessionId: string,
  contextId: string,
  removedAt: string,
) {
  return sessionWorkspaceCopyRemovalActions.project(sessionId, contextId, removedAt);
}

function bridgeRemoteEventStream(
  response: ServerResponse,
  host: HostRecord,
  runtimeEventFilter: RuntimeEventFilter,
  onClosed?: () => void,
) {
  return bridgeRemoteHostEventStream(response, host, {
    getTrustRecord,
    persistHost,
    runtimeEventFilter,
    signedRequestHeaders,
    // The bridge's registration authority: no record means the host is gone,
    // and the bridge must end rather than write the row back.
    //
    // A single-row read, not `listHosts()`. This is consulted once per bridged
    // `host_status` frame and before every dial attempt, per bridge, per open
    // connection; reading the whole table and normalizing every row to answer a
    // question about one machine is the cost the reconciliation on the other
    // side of this file goes out of its way to avoid.
    currentHost: (id) => getHost(id),
    onClosed,
  });
}

function serverTerminalUpgrade() {
  configureTerminalWebSocketUpgrade({
    deployment: deploymentService,
    server,
    bindHost,
    port,
    localHostId: hostId,
    liveTerminalSessions,
    getSession,
    listHosts,
    upsertHost,
    assertLocalWritable,
    assertHostWritable,
    assertTerminalAllowed,
    readLocalTerminalLog,
    requestTerminalRecovery: terminalAttachmentRecovery.request,
    getTrustRecord,
    signedRequestHeaders,
  });
}

// ---------------------------------------------------------------------------
// Spoken renditions. Assistant replies rewritten to be heard rather than read,
// produced lazily on first play and stored so the second listen is free and the
// rewriting can be rated. Reads run on this connection; every write goes
// through the database worker (`speech/store.ts`).
// ---------------------------------------------------------------------------

const speechStore = createSpeechStore({
  db,
  client: daemonDatabase.client,
  newId: randomUUID,
  now,
});

/**
 * The rewriter's cwd, and therefore the only directory its read-only tools can
 * see. A session whose context has been cleaned up resolves to undefined, which
 * downgrades the rendition to the tool-less "timeline" variant rather than
 * pointing a filesystem tool at somewhere arbitrary.
 */
function speechSessionCwd(sessionId: string): string | undefined {
  const session = getStoredSession(db, sessionId);
  if (!session) return undefined;
  return listContexts().find((context) => context.id === session.contextId)?.path;
}

const renditionService = createRenditionService({
  store: speechStore,
  sessionCwd: speechSessionCwd,
  sessionTimeline: async (sessionId) =>
    timelineTurnsFromRuntimeEvents(
      await retainedEvents(sessionId, RENDITION_TIMELINE_EVENT_WINDOW),
    ),
  // No hardcoded model id anywhere in this repo: absent, the SDK picks.
  ...(process.env.AGENT_CANVAS_SPEECH_RENDITION_MODEL?.trim()
    ? { model: process.env.AGENT_CANVAS_SPEECH_RENDITION_MODEL.trim() }
    : {}),
});

const speechActions: Parameters<typeof createDaemonHttpServer>[0]["speechActions"] = {
  createRendition: (request) => renditionService.create(request),
  rateRendition: async (renditionId, request) => {
    const rendition = await speechStore.rateRendition(renditionId, request.rating);
    if (!rendition) throw httpError(404, `Unknown speech rendition: ${renditionId}`);
    return { rendition };
  },
  listRenditions: (query) => ({ renditions: speechStore.listRenditions(query) }),
};

const contentBackupRouteActions = createContentBackupRouteActions({
  assertLocalWritable,
  assertLocalPathApproved,
  contentBearingBackup,
  onRestoreComplete: async () => {
    await sourceSearch.rebuild();
    defaultDerivativeScheduler.reconcile();
  },
});
function workPathApproved(path: string) {
  try {
    assertLocalPathApproved(path, "Work inspection");
    return true;
  } catch {
    return false;
  }
}
maestroService = createMaestroService({
  db,
  client: daemonDatabase.client,
  hostId,
  dataDir,
  daemonUrl: `http://127.0.0.1:${port}`,
  conversation: conversationService,
  providers: providerService,
  launches: sessionLaunchManager,
  contexts: listContexts,
  instances: () => listProviderInstances(db),
  session: getSession,
  isPathApproved: workPathApproved,
  canAccessSession: (owner, id, control) =>
    !deploymentStore.configuration() ||
    (control
      ? ["owner", "full"].includes(deploymentStore.access("session", id, owner))
      : deploymentStore.access("session", id, owner) !== "none"),
  canAccessContext: (owner, id) =>
    !deploymentStore.configuration() ||
    ["owner", "use"].includes(deploymentStore.access("host", hostId, owner)),
  runtimeInputAllowed: (id) => {
    try {
      sessionStopFence.assertInputAllowed(id);
      return true;
    } catch {
      return false;
    }
  },
  assertWorkerRuntimeAllowed: (provider) => {
    assertLocalWritable("Maestro worker launch");
    assertRuntimeAllowed(upsertHost(), provider.kind);
    if (
      !runtimeAdapters.implemented(provider.kind) &&
      !["codex-app-server", "claude-sdk", "opencode-sdk"].includes(provider.transport)
    )
      throw httpError(400, `Runtime adapter is not implemented yet: ${provider.kind}`);
  },
  assertControlAllowed: () => assertLocalWritable("Maestro work control"),
  claimSession: async (session, owner) => {
    if (!deploymentStore.configuration()) return;
    const request = await deploymentService.prepareMaestroLaunch(owner, session.id, {
      runtimeAdapter: session.runtimeAdapter,
      hostId,
      prompt: "",
    });
    await deploymentService.prepareSession(session, request);
  },
  authorizeLaunch: (owner, operationId, request) =>
    deploymentService.prepareMaestroLaunch(owner, operationId, request),
  stop: stopSession,
  inspectWork: (query) =>
    createWorkInspectionActions({
      db,
      localHostId: hostId,
      isPathApproved: workPathApproved,
    }).inspectStored(query),
  terminalFollowUp: (id, text) => addFollowUp(id, { text }),
  emitSpeech: async (utterance) => {
    await emitProviderFact(utterance.sessionId, {
      type: "notice",
      text: utterance.text,
      maestroSpeech: utterance,
    });
  },
  changed: () => eventBus.emit("delta", { kind: "work_updated", hostId } satisfies SseDelta),
});
const skillsManagerCatalog = createSkillsManagerCatalog({ dataDir, hostId, db });
const skillsManagerService = createSkillsManagerService({
  beforeInvoke: (engine) => skillsManagerCatalog.registerContexts(engine, listContexts()),
  legacyPreview: () => skillsManagerCatalog.preview(),
  legacyDocument: (id, file) => skillsManagerCatalog.document(id, file),
  adoptLegacy: (engine, revision) => skillsManagerCatalog.adopt(engine, revision),
  afterMutation: (engine) => skillsManagerCatalog.refresh(engine),
  hostId,
  dataDir,
  listHosts,
  fetchSignedJson,
  assertLocalWritable: () => assertLocalWritable("Skill management"),
  assertHostWritable: (host) => assertHostWritable(host, "Skill management"),
});
const server = createDaemonHttpServer({
  skillsManager: skillsManagerService,
  deployment: deploymentService,
  automations: {
    service: automationService,
    hostId,
    assertWritable: () => assertLocalWritable("Automation management"),
    hosts: () => listHosts().map((host) => host.id),
    relay: async (id, method, path, body) => {
      const remote = listHosts().find((host) => host.id === id);
      if (!remote || id === hostId) throw httpError(404, "Automation owning host is unavailable.");
      if (method !== "GET") assertHostWritable(remote, "Automation management");
      return fetchSignedJson(remote, `${remote.address}${path}`, 30_000, {
        method,
        ...(body
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      });
    },
  },
  maestro: {
    service: maestroService,
    conversation: conversationService,
    ownerId: () => deploymentActor.getStore()?.memberId ?? "local",
  },
  workActions: createWorkInspectionActions({
    db,
    listProviderRequests: listProviderHumanRequests,
    listWorkflowDecisions: () => {
      const titles = new Map(
        workflowStore.listWorkflows().map((workflow) => [workflow.id, workflow.title]),
      );
      return workflowAttentionActions.list({ reason: "human_decision" }).items.map((item) => ({
        item,
        workflowTitle: titles.get(item.workflowId) ?? "Workflow",
      }));
    },
    localHostId: hostId,
    isPathApproved: (path) => {
      try {
        assertLocalPathApproved(path, "Root work inspection");
        return true;
      } catch {
        return false;
      }
    },
    now,
  }),
  bindHost,
  port,
  getTrustRecord,
  backupActions: {
    ...backupActions,
    ...contentBackupRouteActions,
    scheduledBackupState: scheduledBackupService.state,
    updateScheduledBackupConfig: scheduledBackupService.updateConfig,
    runScheduledBackup: scheduledBackupService.runNow,
    retryScheduledBackup: scheduledBackupService.retryBackup,
    validateScheduledBackup: scheduledBackupService.validateBackup,
    restoreScheduledBackup: scheduledBackupService.restoreBackup,
  },
  systemActions: {
    desktopActiveWork: () =>
      liveTerminalSessions.size +
      listSessions().filter((session) =>
        ["queued", "starting", "running", "needs_attention", "stopping"].includes(session.status),
      ).length +
      workflowExecutionStore
        .listRuns()
        .filter((run) => !["succeeded", "failed", "cancelled"].includes(run.status)).length,
    daemonVersion,
    hostId,
    dataDir,
    liveTerminalSessions,
    refreshContexts,
    fleetContexts,
    cleanupContext,
    enqueueWorkspaceCleanup,
    listWorkspaceCleanups: () => workspaceCleanupManager.list(),
    getWorkspaceCleanup: (id) => workspaceCleanupManager.get(id),
    cancelWorkspaceCleanup: (id) => workspaceCleanupManager.cancel(id),
    retryWorkspaceCleanup: (id) => workspaceCleanupManager.retry(id),
    snapshot,
    bootstrap,
  },
  hostActions: {
    localHostId: hostId,
    identityResponse,
    upsertHost,
    createPairingToken,
    completePairing,
    listHosts,
    testHostAddress,
    testSshConnection,
    registerHost,
    retryHost,
    pairWithHost,
    bootstrapHost,
    updateHostDaemon,
    restartLocalDaemon,
    restartHostDaemon,
    updateHost,
    removeHost,
  },
  sessionActions: {
    conversation: async (request, response, url) =>
      (await providerProfilesHttp(request, response, url)) ||
      (process.env.AGENT_CANVAS_MANAGED_SESSIONS_ONLY !== "1" &&
        (await claudeDiscoveryHttp(request, response, url))) ||
      (await claudeSubscriptionsHttp(request, response, url)) ||
      (await codexRuntimeHttp(request, response, url)) ||
      (await providerContinuationHttp(request, response, url)) ||
      (await conversationPreparationHttp(request, response, url)) ||
      (await conversationHttp(request, response, url)),
    review: reviewHttp,
    listSessions,
    fleetSessions,
    listSessionPage,
    fleetSessionPage,
    searchSessions,
    sessionReview,
    sessionPullRequests,
    sessionDiff: (sessionId: string) => sessionDiffActions.sessionDiff(sessionId),
    readTerminalLog,
    createSession,
    allocateSession,
    enqueueSessionLaunch: ({ idempotencyKey, request }) =>
      sessionLaunchManager.enqueue(idempotencyKey, request),
    listSessionLaunches: () => sessionLaunchManager.list(),
    getSessionLaunch: (id) => sessionLaunchManager.get(id),
    cancelSessionLaunch: (id) => sessionLaunchManager.cancel(id),
    retrySessionLaunch: (id) => sessionLaunchManager.retry(id),
    startSessionRelocation: (request: StartSessionRelocationRequest) =>
      sessionRelocationController.start(request),
    listSessionRelocations: () => sessionRelocationController.list(),
    getSessionRelocation: (id) => sessionRelocationController.get(id),
    retrySessionRelocation: (id) => sessionRelocationController.retry(id),
    preflightSessionWorkspaceRelocation: (id, request, signedSourceHostId) =>
      workspaceTransferService.preflightRemote(id, request, signedSourceHostId),
    prepareSessionWorkspaceRelocation: (id, request, signedSourceHostId) =>
      workspaceTransferService.prepareRemote(id, request, signedSourceHostId),
    activateSessionWorkspaceRelocation: (id, signedSourceHostId) =>
      workspaceTransferService.activate(id, signedSourceHostId),
    cleanupSessionWorkspaceRelocation: (id, signedSourceHostId) =>
      workspaceTransferService.cleanup(id, signedSourceHostId),
    preflightSessionProviderRelocation: (request, signedSourceHostId) =>
      providerRelocationTargetService.preflight(request, signedSourceHostId),
    stageSessionProviderRelocation: (request, signedSourceHostId) =>
      providerRelocationTargetService.stage(request, signedSourceHostId),
    validateSessionProviderRelocation: (request, signedSourceHostId) =>
      providerRelocationTargetService.validate(request, signedSourceHostId),
    activateSessionProviderRelocation: (request, signedSourceHostId) =>
      providerRelocationTargetService.activate(request, signedSourceHostId),
    rollbackSessionProviderRelocation: (request, signedSourceHostId) =>
      providerRelocationTargetService.rollback(request, signedSourceHostId),
    addFollowUp,
    renameSession,
    setSessionDisposition,
    projectSessionWorkspaceCopyRemoval,
    stopSession,
    resumeSession,
    reprovisionSessionWorkspace,
    forkSession,
    updateSessionLibraryOverlay,
    deleteSession,
    sendTerminalInput,
    respondToApproval,
    listProviderRequests: sessionApprovalActions.listProviderRequests,
    respondToUserInput,
    listRuntimeEvents: runtimeEventReadActions.replayRuntimeEvents,
    listProviderInstances: listEnabledProviderInstances,
    listAllProviderInstances: () =>
      providerInstanceCrud.listAll().filter(isSupportedProviderInstance),
    createProviderInstance: (request) => providerInstanceCrud.create(request),
    updateProviderInstance: (id, request) => providerInstanceCrud.update(id, request),
    deleteProviderInstance: (id) => providerInstanceCrud.remove(id),
  },
  projectActions: {
    refreshContexts,
    refreshProjects,
    fleetProjects,
    addProject,
    setupDeployment,
  },
  secretsActions: {
    localSecretsSnapshot,
    fleetSecrets,
    ignoreSecretSource,
  },
  secretAccess: { actions: secretAccess, endpoint: fleetSecretEndpoint },
  projectEnvironments,
  attentionActions: {
    fleetAttention,
    resolveAttention,
  },
  speechActions,
  canvasActions: {
    listCanvases,
    createCanvas,
    composeCanvasContext,
    runCanvasNode,
    listCanvasNodes,
    listCanvasLinks,
    listCanvasFrames,
    loadCanvasDocument,
    applyCanvasDocumentMutations,
    askCanvasAi,
    getCanvasContextPackage,
    getCanvasAgentTaskReview,
    runCanvasAgentTask,
    createCanvasWorkspace,
    addCanvasWorkspaceMember,
    acceptCanvasProposal,
    rejectCanvasProposal,
  },
  previewActions: {
    getContextPreview: previewActions.getContextPreview,
    listPreviews: previewActions.listPreviews,
    destroyPreview: previewActions.destroyPreview,
  },
  eventsActions: {
    listEvents,
    fleetEvents,
    eventBus,
    now,
    localHostId: hostId,
    listHosts,
    bridgeRemoteEventStream,
    isFleetRemoteHost: (host: HostRecord) =>
      isFleetRemoteHost(host, {
        localHostId: hostId,
        trust: () => getTrustRecord(host.id),
        // A host we have lost contact with but still trust is exactly the case
        // the bridge's own retry loop exists for.
        //
        // Safe only because the bridge announces a `resync` when it actually
        // reconnects rather than before each attempt. Emitting one per retry
        // would make a single powered-off machine drive a whole-snapshot reload
        // in every open tab every thirty seconds, forever.
        includeErrored: true,
      }),
  },
  libraryActions: {
    localLibrarySnapshot,
    fleetLibrary,
    syncLibrarySkill,
    importLibrarySkill,
    previewLibrarySetup,
    saveLibrarySetup,
    applyLibrarySetup,
    createLibraryPreset,
    updateLibraryPreset,
    deleteLibraryPreset,
    translateLibrarySkill,
    promoteSkillTranslation,
    syncSkillTranslationLink,
    syncLibraryMcp,
    restartLibraryMcp,
    scanLibraryMcps,
    createLibraryMcpDefinition,
    activateLibraryMcp,
    updateLibraryMcpDefinition,
    forgetLibraryMcpDefinition,
    toggleLibraryMcpActivation,
    yankLibraryMcpActivation,
    takeLibraryUnderManagement,
  },
  usageActions: {
    listUsage,
    fleetUsage,
    listUsagePage,
    fleetUsagePage,
    usageSummary,
    fleetUsageSummary,
    backfillUsage,
  },
  externalData: {
    actions: externalDataActions,
    contentStore,
    materializations: contextMaterializations,
    distribution: contextDistribution,
    postgres: postgresConnector,
    notion: notionConnector,
    linear: linearConnector,
    telemetry: telemetryConnectors,
    betterStackUptime: betterStackUptimeConnector,
    sourceSearch,
    operations: externalDataOperations,
    connectorHosts: connectorHostDistribution,
    files: localFileConnector,
    audit: externalDataAudit,
    retention: externalDataRetention,
    stats: externalDataStats,
    allowedOrigins: humanControlOrigins,
    db,
    derivatives: derivativeService,
    fileImports: fileImportService,
    sourceLifecycle,
    sourceOrigins,
    blobGarbageCollector,
    sourceRevisionContent,
    storagePressure,
    workspaceTransfers: workspaceTransferService,
  },
  integrations: {
    catalog: integrationCatalog,
    authorizations: integrationAuthorizations,
    fulfillment: integrationFulfillment,
    routeVerification: integrationRouteVerification,
    fleet: fleetIntegrations,
    oauth: integrationOAuth,
    expectedHost: `127.0.0.1:${port}`,
    installations: managedCliInstallations,
    bindingReuse: integrationBindingReuse,
    capabilityGrants: contextCapabilityGrants,
  },
  integrationMcp: {
    db,
    broker: credentialBroker,
    grants: contextCapabilityGrants,
    expectedHost: `127.0.0.1:${port}`,
    capturePostgres: async (request) =>
      (
        await externalDataOperations.execute({
          connectionId: request.connectionId,
          kind: "integration-mcp-capture-postgres",
          work: (signal) => postgresConnector.captureQuery(request, signal),
        })
      ).result,
    captureBetterStackUptime: async (request) =>
      (
        await externalDataOperations.execute({
          connectionId: request.connectionId,
          kind: "integration-mcp-capture-better-stack-uptime",
          work: (signal) => betterStackUptimeConnector.capture(request, signal),
        })
      ).result,
  },
  integrationSetupMcp: {
    automations: {
      service: automationService,
      contextId: (id) => {
        const session = getSession(id);
        if (!session) throw httpError(404, "Conversation not found.");
        return session.contextId;
      },
    },
    expectedHost: `127.0.0.1:${port}`,
    agentSources: agentSourceOrchestration,
    workflowAuthoring: {
      ...workflowActions,
      runtimePrimitive: workflowPrimitiveAgentAccess,
      authoringPrimitive: workflowPrimitiveAuthoringAccess,
    },
    workflowImprovement: workflowImprovementOrchestration,
    credentialBackends: credentialBackendProfiles,
    genericWebhook: genericWebhookTriggerV3,
    genericWebhookPoller: genericWebhookTriggerV3Poller,
    workflowHeraldManagement,
    orchestration: {
      snapshot: (targetHostId) => Promise.resolve(fleetIntegrations.snapshot(targetHostId)),
      proposeSetup: (request) => Promise.resolve(fleetIntegrations.proposeSetup(request)),
      requestAuthorization: (setupPlanId, targetHostId) =>
        Promise.resolve(fleetIntegrations.requestAuthorization(setupPlanId, targetHostId)),
      getAuthorizationRequest: (requestId, targetHostId) =>
        Promise.resolve(fleetIntegrations.getAuthorizationRequest(requestId, targetHostId)),
      verify: (instanceId, targetHostId) =>
        Promise.resolve(fleetIntegrations.verify(instanceId, targetHostId)),
      requestManagedCliInstallation: (setupPlanId, targetHostId) => {
        if (targetHostId && targetHostId !== hostId) {
          throw new Error("Remote managed CLI installation requests are not implemented.");
        }
        return Promise.resolve(managedCliInstallations.request(setupPlanId));
      },
      getManagedCliInstallation: (requestId, targetHostId) => {
        if (targetHostId && targetHostId !== hostId) return Promise.resolve(undefined);
        try {
          return Promise.resolve(managedCliInstallations.review(requestId));
        } catch {
          return Promise.resolve(undefined);
        }
      },
    },
    authenticateAgentSession: (token) => agentSessionOrchestrationCapabilities.authenticate(token),
    authorizeAgentSession: (token, operation) =>
      agentSessionOrchestrationCapabilities.authorize(token, operation),
    agentWork: {
      listRuns: (sessionId) => contextWorkActions.listRunsForAgent(sessionId),
      getRun: (sessionId, runId) => contextWorkActions.getRunForAgent(sessionId, runId),
      getDependencyHealth: (sessionId, runId) => {
        contextWorkActions.getRunForAgent(sessionId, runId);
        return contextWorkActions.getDependencyHealth(runId);
      },
      start: (sessionId, request) => contextWorkActions.startAsAgent(sessionId, request),
      continueRun: (sessionId, runId, request) =>
        contextWorkActions.continueRunAsAgent(sessionId, runId, request),
      rerun: (sessionId, runId, request) =>
        contextWorkActions.rerunAsAgent(sessionId, runId, request),
      reproduce: (sessionId, runId) => contextWorkActions.reproduceAsAgent(sessionId, runId),
      listOutputs: (sessionId, runId) => contextWorkActions.listOutputsForAgent(sessionId, runId),
      captureOutput: captureAgentOutput,
    },
  },
  contextWorkActions,
  humanControl: {
    humanControl,
    secretAccess,
    projectEnvironments,
    fulfillment: integrationFulfillment,
    oauth: integrationOAuth,
    installations: managedCliInstallations,
    bindingReuse: integrationBindingReuse,
    writeGrants: externalDataOperations,
    credentialBackends: credentialBackendProfiles,
    allowedOrigins: humanControlOrigins,
  },
  credentialBackends: {
    profiles: credentialBackendProfiles,
    allowedOrigins: humanControlOrigins,
  },
  workflowActions: workflowRouteActions,
  workflowAttentionActions,
  workflowExecutionActions,
  workflowPrimitives: {
    deployments: workflowPrimitiveDeployments,
    closeAndResumeBacklog: (runId, actor, reason) =>
      workflowPrimitivesCoordinator.closeAndResumeBacklog(runId, actor, reason),
    resume: (runId, actor, reason) => workflowPrimitivesCoordinator.resume(runId, actor, reason),
    store: workflowPrimitivesStore,
    scripts: workflowScriptRuntime,
    runs: workflowExecutionStore,
    assertWritable: assertLocalWritable,
    wake: () => {
      void workflowPrimitiveSchedules
        .tick()
        .then(() => workflowPrimitivesCoordinator.tick())
        .catch((error) => console.error("Workflow primitive wake failed", error));
    },
  },
  workflowEvaluationActions,
  workflowEvaluationComparisonActions,
  workflowEvaluationContextRevisionActions,
  workflowImprovementActions,
  workflowExtraction: {
    actions: workflowExtractionActions,
    authoring: workflowExtractionAuthoring,
  },
  workflowExtractionMcp: {
    expectedHost: `127.0.0.1:${port}`,
    orchestration: workflowExtractionActions,
    authenticateAgentSession: (token) => agentSessionOrchestrationCapabilities.authenticate(token),
    authorizeAgentSession: (token, operation) =>
      agentSessionOrchestrationCapabilities.authorize(token, operation),
  },
  workflowAuthoringMcp: {
    projects: createWorkflowAuthoringProjectAccess({
      hostId,
      listContexts,
      assertPathApproved: assertLocalPathApproved,
    }),
    primitives: async (binding, sessionId, operation, request) => {
      if (binding.ownerHostId !== hostId) {
        const owner = listHosts().find((host) => host.id === binding.ownerHostId);
        if (!owner) throw httpError(503, "Workflow owner host is unavailable.");
        return fetchSignedJson(
          owner,
          `${owner.address}/api/workflows/authoring-proposals/${encodeURIComponent(binding.proposalId)}/agent-primitives`,
          120_000,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ agentSessionId: sessionId, operation, request }),
          },
        );
      }
      const proposal = workflowAuthoringProposals.get(binding.proposalId);
      if (proposal.sessionId !== sessionId)
        throw httpError(403, "Session is not bound to this proposal.");
      return workflowPrimitiveAuthoringAccess(binding.proposalId, operation, request);
    },
    expectedHost: `127.0.0.1:${port}`,
    authenticate: (token) => agentSessionOrchestrationCapabilities.authenticate(token),
    authorize: (token, operation) =>
      agentSessionOrchestrationCapabilities.authorize(token, operation),
    binding: (sessionId) => {
      const row = db
        .prepare(
          "SELECT proposal_id, owner_host_id FROM workflow_authoring_session_bindings WHERE session_id = ?",
        )
        .get(sessionId) as { proposal_id: string; owner_host_id: string } | undefined;
      return row ? { proposalId: row.proposal_id, ownerHostId: row.owner_host_id } : undefined;
    },
    get: async (binding) => {
      if (binding.ownerHostId === hostId) return workflowAuthoringProposals.get(binding.proposalId);
      const owner = listHosts().find((host) => host.id === binding.ownerHostId);
      if (!owner) throw httpError(503, "Workflow owner host is unavailable.");
      const result = await fetchSignedJson<{
        proposal: import("@agent-canvas/shared").WorkflowAuthoringProposal;
      }>(
        owner,
        `${owner.address}/api/workflows/authoring-proposals/${encodeURIComponent(binding.proposalId)}`,
      );
      return result.proposal;
    },
    update: async (binding, sessionId, input) => {
      if (binding.ownerHostId === hostId) {
        const proposal = workflowAuthoringProposals.get(binding.proposalId);
        if (proposal.sessionId !== sessionId)
          throw httpError(403, "Session is not bound to this proposal.");
        return workflowAuthoringProposals.update(binding.proposalId, input);
      }
      const owner = listHosts().find((host) => host.id === binding.ownerHostId);
      if (!owner) throw httpError(503, "Workflow owner host is unavailable.");
      const result = await fetchSignedJson<{
        proposal: import("@agent-canvas/shared").WorkflowAuthoringProposal;
      }>(
        owner,
        `${owner.address}/api/workflows/authoring-proposals/${encodeURIComponent(binding.proposalId)}/agent-updates`,
        30_000,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...input, agentSessionId: sessionId }),
        },
      );
      return result.proposal;
    },
  },
  workflowBrowserTargetCatalog,
  workflowExternalEventCatalog,
  genericWebhookTriggerV3,
  genericWebhookTriggerV3Poller,
  workflowHeraldManagement,
});

const tailnetBindHost = process.env.AGENT_CANVAS_TAILNET_BIND_HOST;
const tailnetServer = createTailnetFleetListener(server, bindHost, tailnetBindHost);
const browserConfig = await browserConfiguration(credentialBroker);
const browserServer = browserConfig
  ? createBrowserGateway({
      origin: browserConfig.origin,
      store: deploymentService.browserStore,
      daemon: server,
      oauth: googleBrowserOAuth(
        browserConfig.origin,
        browserConfig.clientId,
        browserConfig.clientSecret,
      ),
      controlDirectory: process.env.AGENT_CANVAS_CONTROL_DIR,
      ready: () => deploymentService.controller,
    })
  : undefined;
server.once("close", () => {
  browserServer?.closeAllConnections();
  browserServer?.close();
  claudeSubscriptions.stop();
  claudeDiscovery.stop();
  clearInterval(genericWebhookTriggerV3RecoveryTimer);
  genericWebhookTriggerV3Poller?.stop();
  void workflowBrowserProduction?.close().catch((error: unknown) => {
    console.error("Closing the workflow browser target server failed.", error);
  });
});

upsertHost();
refreshContexts();

serverTerminalUpgrade();
scheduledBackupService.start();
claudeSubscriptions.start();

// The worker must be answering before the first request can arrive, so that no
// caller has to cope with a half-open database. Awaited here rather than at
// construction so the rest of initialization is unaffected — and blocking at
// this point still lags nobody, since nothing is listening yet.
await daemonDatabase.ready;
await historyReader.ready;
await daemonDatabase.client.call("health", undefined);
const ingestStartupObservation = createAwaitedRuntimeEventIngress({
  queue: runtimeEventIngest,
  beforeSubmit: (id) => runtimeEventCoalescer.flush(id),
  activeTurn: () => undefined,
  ingest: ingestRuntimeEvent,
});
for (const session of listSessions()) {
  if (
    session.hostId !== hostId ||
    ["finished", "failed", "stopped", "archived"].includes(session.status)
  )
    continue;
  for (const observation of runtimeObservationInvalidations(
    session.runtimeState,
    runtimeObservationStartupAt,
  )) {
    await ingestStartupObservation({
      ...observation,
      sessionId: session.id,
      providerKind: session.runtimeAdapter,
      providerInstanceId:
        providerService.getBinding(session.id)?.providerInstanceId ??
        defaultInstanceIdForDriver(session.runtimeAdapter),
    });
  }
}
if (process.env.AGENT_CANVAS_MANAGED_SESSIONS_ONLY !== "1") claudeDiscovery.start();

setInterval(() => reportWriteCensus(), 60_000).unref?.();
const structuredStartupSessions = listSessions().map((session) => ({
  ...session,
  providerInstanceId: providerService.getBinding(session.id)?.providerInstanceId,
}));
server.listen(port, bindHost, () => {
  // Marked HERE, inside the listen callback, not before it. The exemption is for
  // writes that happen while nothing is being served — and until this callback
  // runs, nothing is. Marking at the end of module evaluation instead flagged
  // startup work that had not finished settling, which is how the derivatives
  // pipeline's boot drain came to be reported as a serving-path write.
  markServing();
  tailnetServer?.listen(port, tailnetBindHost, () => {
    console.log(`Agent Canvas signed fleet listener ready on ${tailnetBindHost}:${port}`);
  });
  browserServer?.listen(browserConfig!.port, browserConfig!.bindHost, () => {
    console.log(`Agent Canvas browser pilot listening behind ${browserConfig!.origin}`);
  });
  console.log(`Agent Canvas daemon ${daemonVersion} listening at http://${bindHost}:${port}`);
  console.log(`Allowed roots: ${localApprovedRoots().join(", ")}`);
  console.log(`State: ${dbPath}`);
  void (async () => {
    await maestroService?.recover();
  })().catch((error) => console.error("Maestro recovery failed.", error));
  const startupScheduler = createStartupScheduler({
    heartbeat: () => {
      heartbeatSelf();
      void heartbeatRemotes();
    },
    cleanupExpiredContextMaterializations: () => contextMaterializations.cleanupExpired(),
    refreshDueOAuthBindings: () => integrationOAuth.refreshDueBindings(),
    runExternalDataRetention: () => externalDataRetention.run(),
    deferredStartupReconciliation: async () => {
      // Historical replay can be expensive on a long-running worker. Let the
      // supervisor observe a healthy listener before starting work that may
      // block the JavaScript thread while it walks local files and SQLite rows.
      const startedAt = Date.now();
      try {
        recoverStructuredProviderSessions();
        automationService?.start();
        recoverLiveTerminalSessions();
        refreshKnownAdapterSessionIds();
        // Incremental: reads only what each session recorded since the last
        // run, so this is nothing in the steady state.
      } catch (error) {
        console.error("Session startup reconciliation failed.", error);
      }

      await Promise.all([
        sourceSearch.rebuild(),
        contextMaterializations.cleanupExpired(),
        fileImportService.initialize(),
        contentBearingBackup.reconcileStaging(),
      ]).then(
        () => {
          console.log(`Startup reconciliation completed in ${Date.now() - startedAt}ms.`);
        },
        (error) => {
          console.error("External data startup reconciliation failed.", error);
        },
      );
    },
  });
  if (runtimeBenchmark) {
    void runtimeBenchmark
      .run({
        hostId,
        insert: (session) => {
          const context = inferContext(process.env.AGENT_CANVAS_RUNTIME_BENCHMARK_DIR!);
          persistContext(context);
          insertSessionIntoStore(db, { ...session, contextId: context.id });
        },
        push: (event) => runtimeEventCoalescer.push(event),
        drain: drainRuntimeEvents,
      })
      .catch((error) => console.error("Runtime benchmark failed.", error));
  }
  startupScheduler.start();
  previewTick.start();
});
import { assertDesktopWritable } from "./desktop-maintenance";

let shutdownTask: Promise<void> | undefined;
function shutdownDaemon() {
  shutdownTask ??= (async () => {
    shuttingDown = true;
    terminalAttachmentRecovery.dispose();
    await automationService?.stop();
    await codexRuntimes.shutdown();
    claudeSubscriptions.stop();
    claudeDiscovery.stop();
    await skillsManagerService.close();
    server.close();
    server.closeAllConnections();
    try {
      await drainRuntimeEvents();
    } finally {
      await historyReader.client.close();
      await daemonDatabase.client.close();
      db.close();
    }
  })();
  void shutdownTask.then(
    () => process.exit(0),
    (error) => {
      console.error("Daemon drain failed.", error);
      process.exit(1);
    },
  );
}
process.once("SIGTERM", shutdownDaemon);
process.once("SIGINT", shutdownDaemon);
