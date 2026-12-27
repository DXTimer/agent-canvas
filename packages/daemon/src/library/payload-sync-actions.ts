import type {
  AgentHarness,
  HostRecord,
  LibraryActionResponse,
  LibraryMcpSyncRequest,
  LibrarySkillSyncRequest,
  LibrarySnapshotResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import type { McpPayload } from "./mcp-portable-payload";
import type { SkillLocation, SkillPayload } from "./local-discovery";
import {
  broadcastMcpPayloadSync,
  syncMcpPayloadToRemoteHost,
  syncSkillPayloadToRemoteHost,
} from "./remote-sync-actions";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

export function createLibraryPayloadSyncActions({
  currentHostId,
  listHosts,
  fleetLibrary,
  fetchSignedJson,
  sourceSkillPayload,
  sourceMcpPayload,
  discoverLocalSkills,
  persistMcpPayload,
  writeSkillPayload,
}: {
  currentHostId: string;
  /** Deprecated placement-sync dependencies retained for call-site compatibility. */
  restartNeededMcpIds?: Set<string>;
  listHosts: () => HostRecord[];
  fleetLibrary: () => Promise<LibrarySnapshotResponse>;
  fetchSignedJson: FetchSignedJson;
  sourceSkillPayload: (
    skillId: string,
    provided?: SkillPayload,
    sourceVariantId?: string,
  ) => SkillPayload;
  sourceMcpPayload: (mcpId: string, provided?: McpPayload) => McpPayload | Promise<McpPayload>;
  discoverLocalSkills: () => SkillLocation[];
  persistMcpPayload?: (payload: McpPayload) => void;
  discoverLocalMcps?: () => unknown[];
  writeMcpPayload?: (...args: never[]) => void;
  writeSkillPayload: (
    payload: SkillPayload,
    harness: AgentHarness,
    scope: "global" | "project",
    projectPath?: string,
    replace?: boolean,
  ) => void;
}) {
  const syncSkill = async (
    skillId: string,
    request: LibrarySkillSyncRequest & { source?: SkillPayload } = {},
  ): Promise<LibraryActionResponse> => {
    if (!request.harness || !request.scope) {
      throw httpError(400, "Choose a target harness and scope before installing a skill.");
    }
    if (request.scope === "project" && !request.projectPath) {
      throw httpError(400, "Choose a project before installing a project-scoped skill.");
    }
    const payload = sourceSkillPayload(skillId, request.source, request.sourceVariantId);
    if (request.hostId && request.hostId !== currentHostId) {
      const target = listHosts().find((host) => host.id === request.hostId);
      if (!target) throw httpError(404, `Unknown host: ${request.hostId}`);
      await syncSkillPayloadToRemoteHost(fetchSignedJson, target, skillId, payload, {
        harness: request.harness,
        scope: request.scope,
        projectPath: request.projectPath,
        overwrite: request.overwrite,
      });
      return { library: await fleetLibrary() };
    }
    const target = discoverLocalSkills().find(
      (location) =>
        location.skillId === skillId &&
        location.harness === request.harness &&
        location.scope === request.scope &&
        (request.scope === "global" || location.projectPath === request.projectPath),
    );
    if (target?.id === request.sourceVariantId) {
      return { library: await fleetLibrary() };
    }
    if (target && !request.overwrite) {
      throw httpError(
        409,
        `A ${request.harness} copy already exists at ${target.dir}. Review it before replacing files.`,
      );
    }
    writeSkillPayload(
      payload,
      request.harness,
      request.scope,
      request.projectPath,
      request.overwrite,
    );
    return { library: await fleetLibrary() };
  };

  const syncMcp = async (
    mcpId: string,
    request: LibraryMcpSyncRequest & { source?: McpPayload } = {},
  ): Promise<LibraryActionResponse> => {
    const payload = await sourceMcpPayload(mcpId, request.source);
    if (request.hostId && request.hostId !== currentHostId) {
      const target = listHosts().find((host) => host.id === request.hostId);
      if (!target) throw httpError(404, `Unknown host: ${request.hostId}`);
      await syncMcpPayloadToRemoteHost(fetchSignedJson, target, mcpId, payload);
      return { library: await fleetLibrary() };
    }
    if (request.source) {
      if (!persistMcpPayload) throw httpError(500, "Portable MCP registry storage is unavailable.");
      persistMcpPayload(payload);
    }
    if (!request.hostId && !request.source) {
      const failures = await broadcastMcpPayloadSync({
        fetchSignedJson,
        hosts: listHosts(),
        currentHostId,
        mcpId,
        payload,
      });
      if (failures.length) {
        throw httpError(502, `MCP definition could not reach: ${failures.join(", ")}`);
      }
    }
    return { library: await fleetLibrary() };
  };

  return { syncSkill, syncMcp };
}
