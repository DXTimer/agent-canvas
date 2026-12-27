import type { HostRecord, LibrarySkillSyncRequest } from "@agent-canvas/shared";
import { fanOutToFleet, type FetchSignedJson } from "../hosts/fleet-fan-out";
import type { SkillPayload } from "./local-discovery";
import type { McpPayload } from "./mcp-portable-payload";

/**
 * Both broadcast functions below fan out to every PAIRED host (strict — a host
 * still `state: "error"` is excluded, unlike the inclusive read predicate).
 * These functions receive a raw host list rather than a `pairedRemoteHosts()`
 * closure, so the strict filter stays inlined here.
 */
function strictlyPairedHosts(hosts: HostRecord[], currentHostId: string) {
  return hosts.filter((host) => host.id !== currentHostId && host.pairing?.state === "paired");
}

export function syncSkillPayloadToRemoteHost(
  fetchSignedJson: FetchSignedJson,
  host: HostRecord,
  skillId: string,
  payload: SkillPayload,
  target: Pick<LibrarySkillSyncRequest, "harness" | "scope" | "projectPath" | "overwrite"> = {},
) {
  return fetchSignedJson(
    host,
    `${host.address}/api/library/skills/${encodeURIComponent(skillId)}/sync`,
    2_500,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: payload, ...target }),
    },
  );
}

export function broadcastSkillPayloadSync({
  fetchSignedJson,
  hosts,
  currentHostId,
  skillId,
  payload,
}: {
  fetchSignedJson: FetchSignedJson;
  hosts: HostRecord[];
  currentHostId: string;
  skillId: string;
  payload: SkillPayload;
}) {
  return fanOutToFleet({
    remoteHosts: strictlyPairedHosts(hosts, currentHostId),
    fetch: (host) => syncSkillPayloadToRemoteHost(fetchSignedJson, host, skillId, payload),
  });
}

export function syncMcpPayloadToRemoteHost(
  fetchSignedJson: FetchSignedJson,
  host: HostRecord,
  mcpId: string,
  payload: McpPayload,
) {
  return fetchSignedJson(
    host,
    `${host.address}/api/library/mcps/${encodeURIComponent(mcpId)}/sync`,
    2_500,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: payload }),
    },
  );
}

export function broadcastMcpPayloadSync({
  fetchSignedJson,
  hosts,
  currentHostId,
  mcpId,
  payload,
}: {
  fetchSignedJson: FetchSignedJson;
  hosts: HostRecord[];
  currentHostId: string;
  mcpId: string;
  payload: McpPayload;
}) {
  return fanOutToFleet({
    remoteHosts: strictlyPairedHosts(hosts, currentHostId),
    fetch: (host) => syncMcpPayloadToRemoteHost(fetchSignedJson, host, mcpId, payload),
  }).then(({ failures }) => failures.map((failure) => failure.hostId));
}
