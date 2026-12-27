import { prepareCodexHome } from "./provider-runtime/codex-app-server/codex-home-layout";
import { dirname, join } from "node:path";
import type {
  ProviderInstanceRecord,
  SessionLibraryOverlay,
  SessionRecord,
  StartSessionRequest,
} from "@agent-canvas/shared";
import {
  defaultInstanceIdForDriver,
  defaultNewSessionInstanceIdForKind,
} from "@agent-canvas/shared";
import type { createContextCapabilityGrants } from "../integrations/capability-grants";
import { getMcpDefinition } from "../library/mcp-registry-store";
import {
  extractionCapabilityOperationsForLaunch,
  workflowExtractionIdForAuthoringSession,
} from "../workflow/extraction-authoring";
import type { createAgentSessionOrchestrationCapabilities } from "./agent-session-orchestration-capabilities";
import type { ProviderService } from "./provider-runtime/provider-service";
import type { InfisicalHostRuntime } from "../secrets/infisical-host-runtime";
import {
  materializeSessionLibraryOverlay,
  removeSessionLibraryOverlay,
  clearSessionLibraryOverlay,
  resolveSessionLibraryOverlay,
} from "./session-library-overlay";

/** Structural match for index.ts's own private `DaemonDatabase` facade over bun:sqlite. */
export type OverlayPreparationDatabaseStatement = {
  get<T = Record<string, never>>(...params: unknown[]): T;
  all<T = Record<string, never>>(...params: unknown[]): T[];
  run(...params: unknown[]): unknown;
};
export type OverlayPreparationDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): OverlayPreparationDatabaseStatement;
};

export type LibraryOverlayPreparationDeps = {
  db: OverlayPreparationDatabase;
  dataDir: string;
  port: number;
  listProviderInstances: (db: OverlayPreparationDatabase) => ProviderInstanceRecord[];
  isSupportedProviderInstance: (instance: ProviderInstanceRecord) => boolean;
  contextCapabilityGrants: ReturnType<typeof createContextCapabilityGrants>;
  agentSessionOrchestrationCapabilities: ReturnType<
    typeof createAgentSessionOrchestrationCapabilities
  >;
  /**
   * A thunk, not a direct value: index.ts constructs this preparation module
   * before `providerService` exists (mirrors the `providerService: () =>
   * providerService` late-bound pattern already used for
   * `createSessionLifecycleActions`). Only read at call time, once the real
   * provider service is guaranteed to be initialized.
   */
  providerService: () => Pick<ProviderService, "getBinding">;
  secretRuntime?: Pick<InfisicalHostRuntime, "list">;
};

/**
 * Verbatim extraction of index.ts's `resolveLocalLibraryOverlay` /
 * `prepareLocalLibraryOverlay` / `prepareLocalForkLibraryOverlay`. These issue
 * short-lived credential-grant tokens and materialize a per-session Library
 * overlay (MCP defs + skills) on disk before a provider process starts.
 */
export function createLibraryOverlayPreparation({
  db,
  dataDir,
  port,
  listProviderInstances,
  isSupportedProviderInstance,
  contextCapabilityGrants,
  agentSessionOrchestrationCapabilities,
  providerService,
  secretRuntime,
}: LibraryOverlayPreparationDeps) {
  function resolveLocalLibraryOverlay(
    overlay: SessionLibraryOverlay | undefined,
  ): SessionLibraryOverlay | undefined {
    return resolveSessionLibraryOverlay(db, overlay);
  }

  async function prepareLocalLibraryOverlay(session: SessionRecord, request: StartSessionRequest) {
    const existingAuthoring = db
      .prepare("SELECT proposal_id FROM workflow_authoring_session_bindings WHERE session_id = ?")
      .get<{ proposal_id: string }>(session.id);
    if (!request.workflowAuthoring && existingAuthoring)
      throw new Error(
        "A bound workflow authoring session cannot be recreated with generic capabilities.",
      );
    if (request.workflowAuthoring) {
      const context = db
        .prepare("SELECT path,managed_by FROM filesystem_contexts WHERE id = ?")
        .get<{ path: string; managed_by?: string }>(session.contextId);
      if (
        request.reservedSessionId !== session.id ||
        !context ||
        dirname(context.path) !== join(dataDir, "workflow-authoring") ||
        context.managed_by !== "agent-canvas"
      ) {
        throw new Error(
          "Workflow authoring requires its exact managed workspace and reserved session.",
        );
      }
      if (request.liveCapabilities?.length || request.launchOptions?.libraryOverlay?.items.length)
        throw new Error(
          "Workflow authoring cannot inherit unrelated connections or library tools.",
        );
      session.launchOptions ??= {};
      session.launchOptions.libraryOverlay = { items: [] };
      db.prepare(
        "INSERT OR IGNORE INTO workflow_authoring_session_bindings (session_id, proposal_id, owner_host_id) VALUES (?, ?, ?)",
      ).run(
        session.id,
        request.workflowAuthoring.proposalId,
        request.workflowAuthoring.ownerHostId,
      );
      const bound = db
        .prepare(
          "SELECT proposal_id, owner_host_id FROM workflow_authoring_session_bindings WHERE session_id = ?",
        )
        .get<{ proposal_id: string; owner_host_id: string }>(session.id);
      if (
        bound?.proposal_id !== request.workflowAuthoring.proposalId ||
        bound.owner_host_id !== request.workflowAuthoring.ownerHostId
      ) {
        throw new Error("Workflow authoring session binding changed.");
      }
    }
    if (!request.workflowExtraction && workflowExtractionIdForAuthoringSession(db, session.id)) {
      throw new Error(
        "A bound workflow extraction session cannot be recreated with generic capabilities.",
      );
    }
    const capabilities = request.liveCapabilities ?? [];
    const instanceId =
      request.providerInstanceId ?? defaultNewSessionInstanceIdForKind(request.runtimeAdapter);
    const instance = listProviderInstances(db).find((candidate) => candidate.id === instanceId);
    if (!instance || !instance.enabled || !isSupportedProviderInstance(instance)) {
      throw new Error(`Unknown provider instance: ${instanceId}`);
    }
    const issued = [] as Array<ReturnType<typeof contextCapabilityGrants.issueForSession>>;
    const extractionOperations = extractionCapabilityOperationsForLaunch(db, session, request);
    const authoringOperations = request.workflowAuthoring
      ? (["workflow.authoring.read", "workflow.authoring.update"] as const)
      : undefined;
    const orchestrationCapability = agentSessionOrchestrationCapabilities.issue(
      session,
      extractionOperations
        ? { operations: extractionOperations }
        : authoringOperations
          ? { operations: [...authoringOperations] }
          : undefined,
    );
    const headerOverrides: Record<string, Record<string, string>> = {};
    session.launchOptions ??= {};
    session.launchOptions.libraryOverlay ??= { items: [] };
    try {
      const seenInstances = new Set<string>();
      for (const requested of capabilities) {
        if (seenInstances.has(requested.integrationInstanceId)) {
          throw new Error("A session cannot request duplicate grants for one integration.");
        }
        seenInstances.add(requested.integrationInstanceId);
        const capability = contextCapabilityGrants.issueForSession(
          session,
          session.contextMode ?? "pinned",
          requested,
        );
        issued.push(capability);
        if (capability.libraryMcpDefinitionId) {
          const definition = getMcpDefinition(db, capability.libraryMcpDefinitionId);
          const expectedUrl = `http://127.0.0.1:${port}/mcp/integrations/${encodeURIComponent(requested.integrationInstanceId)}`;
          if (
            !definition ||
            definition.transport !== "http" ||
            definition.url !== expectedUrl ||
            definition.env.length > 0 ||
            definition.headers.length > 0
          ) {
            throw new Error(
              "The integration MCP definition is unavailable or not credential-free.",
            );
          }
          headerOverrides[definition.id] = { authorization: `Bearer ${capability.token}` };
          session.launchOptions ??= {};
          session.launchOptions.libraryOverlay ??= { items: [] };
          if (
            !session.launchOptions.libraryOverlay.items.some(
              (item) => item.kind === "mcp" && item.assetId === definition.id,
            )
          ) {
            session.launchOptions.libraryOverlay.items.push({
              kind: "mcp",
              assetId: definition.id,
            });
          }
        }
      }
      await materializeSessionLibraryOverlay({
        secretRuntime,
        db,
        dataDir,
        session,
        transport: instance.transport,
        ...codexOverlayStorage(instance),
        mcpHeaderOverrides: headerOverrides,
        additionalMcps: [
          {
            name: "agent-canvas",
            config: {
              url: `http://127.0.0.1:${port}${extractionOperations ? "/mcp/workflow-extraction" : request.workflowAuthoring ? "/mcp/workflow-authoring" : "/mcp/agent-canvas"}`,
              transport: "http",
              // Credential-free discovery is safe to repeat; access grants remain daemon-enforced.
              ...(instance.transport === "codex-app-server"
                ? {
                    tools: { list_integration_catalog: { approval_mode: "approve" } },
                  }
                : {}),
              headers: { authorization: `Bearer ${orchestrationCapability.token}` },
            },
          },
        ],
        agentSessionCapability: {
          daemonUrl: `http://127.0.0.1:${port}`,
          token: orchestrationCapability.token,
        },
      });
      return {
        orchestrationCapabilityId: orchestrationCapability.capability.id,
        rollback: () => {
          contextCapabilityGrants.revokeSession(session.id);
          void agentSessionOrchestrationCapabilities
            .revokeSession(session.id)
            .catch((error: unknown) => {
              console.error(
                `Revoking the orchestration credential for \${session.id} failed.`,
                error,
              );
            });
          removeSessionLibraryOverlay(dataDir, session.id);
        },
      };
    } catch (error) {
      contextCapabilityGrants.revokeSession(session.id);
      void agentSessionOrchestrationCapabilities
        .revokeSession(session.id)
        .catch((error: unknown) => {
          console.error(`Revoking the orchestration credential for \${session.id} failed.`, error);
        });
      removeSessionLibraryOverlay(dataDir, session.id);
      throw error;
    } finally {
      orchestrationCapability.token = "";
      for (const capability of issued) capability.token = "";
      for (const headers of Object.values(headerOverrides)) headers.authorization = "";
    }
  }

  async function prepareLocalForkLibraryOverlay(child: SessionRecord, parent: SessionRecord) {
    if (workflowExtractionIdForAuthoringSession(db, parent.id)) {
      throw new Error(
        "Workflow extraction authoring sessions cannot be forked into broader agents.",
      );
    }
    child.launchOptions ??= {};
    child.launchOptions.libraryOverlay ??= { items: [] };
    const instanceId =
      providerService().getBinding(parent.id)?.providerInstanceId ??
      defaultInstanceIdForDriver(parent.runtimeAdapter);
    const instance = listProviderInstances(db).find((candidate) => candidate.id === instanceId);
    if (!instance || !instance.enabled || !isSupportedProviderInstance(instance)) {
      throw new Error(`Unknown provider instance: ${instanceId}`);
    }
    const orchestrationCapability = agentSessionOrchestrationCapabilities.issue(child);
    try {
      await materializeSessionLibraryOverlay({
        secretRuntime,
        db,
        dataDir,
        session: child,
        transport: instance.transport,
        ...codexOverlayStorage(instance),
        additionalMcps: [
          {
            name: "agent-canvas",
            config: {
              url: `http://127.0.0.1:${port}/mcp/agent-canvas`,
              transport: "http",
              // Credential-free discovery is safe to repeat; access grants remain daemon-enforced.
              ...(instance.transport === "codex-app-server"
                ? {
                    tools: { list_integration_catalog: { approval_mode: "approve" } },
                  }
                : {}),
              headers: { authorization: `Bearer ${orchestrationCapability.token}` },
            },
          },
        ],
        agentSessionCapability: {
          daemonUrl: `http://127.0.0.1:${port}`,
          token: orchestrationCapability.token,
        },
      });
      return () => {
        void agentSessionOrchestrationCapabilities
          .revokeSession(child.id)
          .catch((error: unknown) => {
            console.error(`Revoking the orchestration credential for \${child.id} failed.`, error);
          });
        removeSessionLibraryOverlay(dataDir, child.id);
      };
    } catch (error) {
      void agentSessionOrchestrationCapabilities.revokeSession(child.id).catch((error: unknown) => {
        console.error(`Revoking the orchestration credential for \${child.id} failed.`, error);
      });
      removeSessionLibraryOverlay(dataDir, child.id);
      throw error;
    } finally {
      orchestrationCapability.token = "";
    }
  }

  /**
   * Re-materialize the overlay tree for a session that ALREADY EXISTS, from
   * whatever `launchOptions.libraryOverlay` currently says.
   *
   * Two callers need this and neither can use the start/fork paths above: the
   * amendment route (the overlay changed under a session) and resume (the
   * generated tools are cleared whenever a session stops, so a resumed session
   * would otherwise point `--plugin-dir` at a path that no longer exists and
   * silently lose every skill and MCP it was started with).
   *
   * A fresh orchestration capability is minted rather than reused: tokens are
   * only ever handed to a process through its private overlay env file, and the
   * plaintext of the original is long gone. Issuing another one does not
   * invalidate the live process's token — capabilities are revoked per session,
   * not superseded per issue — so a running agent keeps working either way.
   */
  async function prepareAmendedLibraryOverlay(
    session: SessionRecord,
    targetProviderInstanceId?: string,
  ) {
    if (workflowExtractionIdForAuthoringSession(db, session.id)) {
      throw new Error(
        "Workflow extraction authoring sessions cannot rotate into the generic amended overlay.",
      );
    }
    if (session.launchOptions?.libraryOverlayError)
      throw new Error(session.launchOptions.libraryOverlayError);
    const authoring = db
      .prepare(
        "SELECT proposal_id, owner_host_id FROM workflow_authoring_session_bindings WHERE session_id = ?",
      )
      .get<{ proposal_id: string; owner_host_id: string }>(session.id);
    if (authoring) {
      // Resume/continuation must reconstruct the original scoped tools, even
      // after Stop revoked their tokens. Never rotate an author into a coder.
      await prepareLocalLibraryOverlay(session, {
        runtimeAdapter: session.runtimeAdapter,
        prompt: "",
        reservedSessionId: session.id,
        providerInstanceId:
          targetProviderInstanceId ?? providerService().getBinding(session.id)?.providerInstanceId,
        launchOptions: session.launchOptions,
        workflowAuthoring: {
          proposalId: authoring.proposal_id,
          ownerHostId: authoring.owner_host_id,
        },
      });
      return;
    }
    if (!session.launchOptions?.libraryOverlay) {
      clearSessionLibraryOverlay(dataDir, session.id);
      return;
    }
    const instanceId =
      targetProviderInstanceId ??
      providerService().getBinding(session.id)?.providerInstanceId ??
      defaultInstanceIdForDriver(session.runtimeAdapter);
    const instance = listProviderInstances(db).find((candidate) => candidate.id === instanceId);
    if (!instance || !instance.enabled || !isSupportedProviderInstance(instance)) {
      throw new Error(`Unknown provider instance: ${instanceId}`);
    }
    const orchestrationCapability = agentSessionOrchestrationCapabilities.issue(session);
    try {
      await materializeSessionLibraryOverlay({
        secretRuntime,
        db,
        dataDir,
        session,
        transport: instance.transport,
        ...codexOverlayStorage(instance),
        additionalMcps: [
          {
            name: "agent-canvas",
            config: {
              url: `http://127.0.0.1:${port}/mcp/agent-canvas`,
              transport: "http",
              // Credential-free discovery is safe to repeat; access grants remain daemon-enforced.
              ...(instance.transport === "codex-app-server"
                ? {
                    tools: { list_integration_catalog: { approval_mode: "approve" } },
                  }
                : {}),
              headers: { authorization: `Bearer ${orchestrationCapability.token}` },
            },
          },
        ],
        agentSessionCapability: {
          daemonUrl: `http://127.0.0.1:${port}`,
          token: orchestrationCapability.token,
        },
      });
    } catch (error) {
      clearSessionLibraryOverlay(dataDir, session.id);
      throw error;
    } finally {
      orchestrationCapability.token = "";
    }
  }

  return {
    resolveLocalLibraryOverlay,
    prepareLocalLibraryOverlay,
    prepareLocalForkLibraryOverlay,
    prepareAmendedLibraryOverlay,
  };
}

function codexOverlayStorage(instance: { kind: string; config: Record<string, unknown> }) {
  if (instance.kind !== "codex-cli") return {};
  const layout = prepareCodexHome(instance.config);
  return {
    sourceCodexHome: layout.effectiveHomePath,
    sourceCodexSharedHome: layout.sharedHomePath,
    sourceCodexSqliteHome: layout.sqliteHomePath,
  };
}
