import type {
  LibraryActionResponse,
  AgentHarness,
  LibraryMcpActivation,
  LibraryMcpActivationRequest,
  LibraryMcpDefinitionRequest,
  LibraryMcpDefinitionUpdateRequest,
  LibraryMcpForgetRequest,
  LibraryMcpToggleRequest,
  LibraryMcpYankRequest,
  LibrarySnapshotResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { now, stableId } from "../system/ids";
import { mcpSha, mcpTransport } from "./mcp-config";
import { mcpDefinitionVersion, validateMcpDefinitionRequest } from "./mcp-definition-requests";
import { portableizeMcpConfig, validateMcpSecretReferences } from "./mcp-secret-bindings";
import { activationConfigForDefinition, mcpConfigFromRawForHarness } from "./mcp-definitions";
import { removeMcpPayload, writeMcpActivationConfig } from "./mcp-installation";
import type { McpLocation } from "./mcp-config";
import type { McpActivationWithRawConfig, McpDefinitionWithRawConfigs } from "./records";
import { mcpRawConfigForHarness } from "./variant-mappers";

type McpRegistryActions = {
  getDefinition: (definitionId: string) => McpDefinitionWithRawConfigs | undefined;
  persistDefinition: (definition: McpDefinitionWithRawConfigs) => void;
  listActivations: (definitionId?: string) => LibraryMcpActivation[];
  getActivation: (activationId: string) => LibraryMcpActivation | undefined;
  persistActivation: (activation: LibraryMcpActivation) => void;
  deleteDefinition: (definitionId: string) => void;
};

export function createLibraryMcpActions({
  hostId,
  registry,
  restartNeededMcpIds,
  fleetLibrary,
  timestamp = now,
  discoverLocalMcps,
}: {
  hostId: string;
  registry: McpRegistryActions;
  restartNeededMcpIds: Set<string>;
  fleetLibrary: () => Promise<LibrarySnapshotResponse>;
  timestamp?: () => string;
  discoverLocalMcps: () => McpLocation[];
}) {
  const createDefinition = async (
    request: LibraryMcpDefinitionRequest,
  ): Promise<LibraryActionResponse> => {
    const definition = validateMcpDefinitionRequest(request);
    const existing = registry.getDefinition(definition.id);
    registry.persistDefinition({
      ...definition,
      rawConfigs: existing?.rawConfigs ?? definition.rawConfigs,
      discoveredFrom: existing?.discoveredFrom ?? definition.discoveredFrom,
      createdAt: existing?.createdAt ?? definition.createdAt,
    });
    return { library: await fleetLibrary() };
  };

  const updateDefinition = async (
    definitionId: string,
    request: LibraryMcpDefinitionUpdateRequest,
  ): Promise<LibraryActionResponse> => {
    const existing = registry.getDefinition(definitionId);
    if (!existing) throw httpError(404, `Unknown MCP definition: ${definitionId}`);
    if ("kind" in request) {
      if (
        request.kind !== "references" ||
        Object.keys(request).some(
          (key) => !["kind", "expectedUpdatedAt", "secretReferences"].includes(key),
        )
      )
        throw httpError(400, "Invalid MCP reference update.");
      if (request.expectedUpdatedAt !== existing.updatedAt)
        throw httpError(409, "MCP definition changed. Reload before updating references.");
      if (
        !request.secretReferences ||
        typeof request.secretReferences !== "object" ||
        Array.isArray(request.secretReferences)
      )
        throw httpError(400, "Provide the complete MCP reference mapping.");
      const secretReferences = validateMcpSecretReferences(request.secretReferences);
      const slots = new Set(
        (existing.secretRequirements ?? []).map((requirement) => requirement.id),
      );
      if (Object.keys(secretReferences).some((slot) => !slots.has(slot)))
        throw httpError(400, "Bind only declared MCP placeholders.");
      const next = { ...existing, source: "local" as const, secretReferences };
      registry.persistDefinition({
        ...next,
        version: mcpDefinitionVersion(next),
        updatedAt: new Date(
          Math.max(Date.parse(timestamp()), Date.parse(existing.updatedAt) + 1),
        ).toISOString(),
      });
      restartNeededMcpIds.add(definitionId);
      return { library: await fleetLibrary() };
    }
    const next = validateMcpDefinitionRequest(request);
    const requirements = new Map(next.secretRequirements?.map((item) => [item.id, item]));
    // Retain harness-specific settings that the common editor does not expose.
    for (const [harness, raw] of Object.entries(existing.templates ?? existing.rawConfigs ?? {})) {
      const previous = mcpConfigFromRawForHarness(harness as AgentHarness, raw);
      if (!previous)
        throw httpError(
          400,
          "Cannot edit an unparseable MCP template. Update its source configuration first.",
        );
      const portable = portableizeMcpConfig({
        ...previous,
        command: request.command || undefined,
        args: request.args,
        url: request.url || undefined,
        env: request.env,
        headers: request.headers,
        type: request.transport === "stdio" ? undefined : request.transport,
        transport: undefined,
      });
      if (Object.keys(portable.values).length)
        throw httpError(
          400,
          "Migrate literal credentials to Infisical references before editing this definition.",
        );
      next.templates![harness as AgentHarness] = mcpRawConfigForHarness(
        harness as AgentHarness,
        portable.template,
      );
      for (const item of portable.requirements) requirements.set(item.id, item);
    }
    next.rawConfigs = next.templates!;
    next.secretRequirements = [...requirements.values()];
    next.version = mcpDefinitionVersion(next);
    registry.persistDefinition({
      ...next,
      id: definitionId,
      rawConfigs: next.rawConfigs,
      templates: next.templates,
      secretRequirements: next.secretRequirements,
      discoveredFrom: existing.discoveredFrom,
      createdAt: existing.createdAt,
    });
    return { library: await fleetLibrary() };
  };

  const activate = async (
    definitionId: string,
    request: LibraryMcpActivationRequest,
  ): Promise<LibraryActionResponse> => {
    const definition = registry.getDefinition(definitionId);
    if (!definition) throw httpError(404, `Unknown MCP definition: ${definitionId}`);
    const { path, scope, enabled, config } = writeMcpActivationConfig(definition, request);
    const seenAt = timestamp();
    const activation: McpActivationWithRawConfig = {
      id: stableId(
        `mcp-activation:${hostId}:${request.harness}:${scope}:${path}:${definition.name}`,
      ),
      definitionId,
      name: definition.name,
      harness: request.harness,
      scope,
      hostId,
      path,
      projectPath: request.projectPath,
      transport: mcpTransport(config, config.type ?? config.transport),
      enabled,
      status: enabled ? "active" : "disabled",
      hash: mcpSha(config),
      env: Object.keys(config.env ?? {}),
      headers: Object.keys(config.headers ?? {}),
      command: config.command,
      args: config.args ?? [],
      url: config.url,
      rawConfig: mcpRawConfigForHarness(request.harness, config),
      createdAt: seenAt,
      lastSeenAt: seenAt,
    };
    registry.persistActivation(activation);
    restartNeededMcpIds.add(definitionId);
    return { library: await fleetLibrary() };
  };

  const toggle = async (
    activationId: string,
    request: LibraryMcpToggleRequest,
  ): Promise<LibraryActionResponse> => {
    const activation = registry.getActivation(activationId);
    if (!activation) throw httpError(404, `Unknown MCP activation: ${activationId}`);
    const definition = registry.getDefinition(activation.definitionId);
    if (!definition) throw httpError(404, `Unknown MCP definition: ${activation.definitionId}`);
    writeMcpActivationConfig(
      definition,
      {
        harness: activation.harness,
        scope: activation.scope,
        projectPath: activation.projectPath,
        enabled: request.enabled,
      },
      activation.path,
    );
    registry.persistActivation({
      ...activation,
      enabled: request.enabled,
      status: request.enabled ? "active" : "disabled",
      lastSeenAt: timestamp(),
    });
    restartNeededMcpIds.add(activation.definitionId);
    return { library: await fleetLibrary() };
  };

  const yank = async (
    activationId: string,
    request: LibraryMcpYankRequest = {},
  ): Promise<LibraryActionResponse> => {
    const activation = registry.getActivation(activationId);
    if (!activation) throw httpError(404, `Unknown MCP activation: ${activationId}`);
    const mode = request.mode ?? "remove";
    if (mode === "disable") {
      return toggle(activationId, { enabled: false });
    }
    const definition = registry.getDefinition(activation.definitionId);
    if (!definition) throw httpError(404, `Unknown MCP definition: ${activation.definitionId}`);
    const managedConfig = activationConfigForDefinition(
      definition,
      activation.harness,
      activation.enabled,
    );
    if (mcpSha(managedConfig) !== activation.hash) {
      throw httpError(
        409,
        "The Library definition does not reproduce this MCP placement exactly. Scan/import it again before removing the placement.",
      );
    }
    const live = discoverLocalMcps().find(
      (location) =>
        location.name === activation.name &&
        location.harness === activation.harness &&
        location.scope === activation.scope &&
        location.projectPath === activation.projectPath &&
        location.path === activation.path,
    );
    if (live && live.sha !== activation.hash) {
      throw httpError(
        409,
        "The MCP placement changed after import. Scan again before removing it.",
      );
    }
    removeMcpPayload(
      activation.name,
      activation.harness,
      activation.scope,
      activation.projectPath,
      activation.path,
    );
    registry.persistActivation({
      ...activation,
      enabled: false,
      status: "yanked",
      lastSeenAt: timestamp(),
    });
    restartNeededMcpIds.add(activation.definitionId);
    return { library: await fleetLibrary() };
  };

  const forgetDefinition = async (
    definitionId: string,
    request: LibraryMcpForgetRequest = {},
  ): Promise<LibraryActionResponse> => {
    const definition = registry.getDefinition(definitionId);
    if (!definition) throw httpError(404, `Unknown MCP definition: ${definitionId}`);
    const active = registry
      .listActivations(definitionId)
      .filter((activation) => activation.status !== "yanked");
    if (active.length && !request.force) {
      throw httpError(
        400,
        "MCP definition still has active placements. Yank them first or force forget.",
      );
    }
    registry.deleteDefinition(definitionId);
    return { library: await fleetLibrary() };
  };

  const restart = async (mcpId: string): Promise<LibraryActionResponse> => {
    restartNeededMcpIds.delete(mcpId);
    return { library: await fleetLibrary() };
  };

  return {
    createDefinition,
    updateDefinition,
    activate,
    yank,
    toggle,
    forgetDefinition,
    restart,
  };
}
