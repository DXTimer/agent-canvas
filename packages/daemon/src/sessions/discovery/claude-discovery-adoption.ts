import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type {
  ClaudeSessionDiscoverySnapshot,
  DiscoveredClaudeSession,
  ClaudeDiscoverySourceHealth,
} from "../../../../shared/src/session-discovery";
import { httpError } from "../../http";

export type ClaudeDiscoveryAdoptionTarget = {
  discoveryId: string;
  nativeSessionId: string;
  backgroundId: string;
  configDir: string;
  cwd: string;
  title: string;
};

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
export const CLAUDE_BACKGROUND_ID = /^[a-z\d][a-z\d-]{0,255}$/i;

export function claudeDiscoveryAdoptionAvailability(
  row: DiscoveredClaudeSession,
  health: ClaudeDiscoverySourceHealth | undefined,
  now = Date.now(),
): NonNullable<DiscoveredClaudeSession["adoption"]> {
  if (row.managedSessionId)
    return { available: false, reason: "This Claude session is already in Canvas." };
  if (row.kind !== "background")
    return {
      available: false,
      reason:
        "Move this Claude session to the background from its original terminal before bringing it into Canvas.",
    };
  const observedAt = Date.parse(row.agentsObservedAt ?? "");
  if (
    row.stale ||
    health?.error ||
    !health?.lastSuccessAt ||
    !Number.isFinite(observedAt) ||
    now - observedAt > 75_000 ||
    observedAt > now + 5_000
  ) {
    return {
      available: false,
      reason: "Refresh Claude discovery before bringing this session into Canvas.",
    };
  }
  if (
    !row.nativeSessionId ||
    !UUID.test(row.nativeSessionId) ||
    !row.backgroundId ||
    !CLAUDE_BACKGROUND_ID.test(row.backgroundId)
  ) {
    return {
      available: false,
      reason: "Claude has not exposed a supported native identity for this session.",
    };
  }
  if (!row.cwd || !isAbsolute(row.cwd) || !isAbsolute(row.configDir)) {
    return {
      available: false,
      reason: "Claude has not exposed a valid local workspace for this session.",
    };
  }
  return { available: true };
}

/** Only native `claude attach` targets can be adopted without creating a second writer. */
export async function validateClaudeDiscoveryAdoption(
  snapshot: ClaudeSessionDiscoverySnapshot,
  discoveryId: string,
  now = Date.now(),
): Promise<ClaudeDiscoveryAdoptionTarget> {
  const row = snapshot.sessions.find((session) => session.id === discoveryId);
  if (!row) throw httpError(404, "The discovered Claude session is no longer available.");
  const health = snapshot.sources.find(
    (source) => source.configDir === row.configDir && source.source === "claude-agents",
  );
  const availability = claudeDiscoveryAdoptionAvailability(row, health, now);
  if (!availability.available) throw httpError(409, availability.reason!);
  const workspace = await stat(row.cwd!).catch(() => undefined);
  if (!workspace?.isDirectory())
    throw httpError(409, "The discovered Claude workspace is no longer available.");
  return {
    discoveryId: row.id,
    nativeSessionId: row.nativeSessionId!,
    backgroundId: row.backgroundId!,
    configDir: resolve(row.configDir),
    cwd: resolve(row.cwd!),
    title: row.name ?? `Claude ${row.backgroundId}`,
  };
}
