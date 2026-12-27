import { defaultInstanceIdForDriver } from "@agent-canvas/shared";
import type { SessionStoreDatabase } from "../store";
import type { ManagedClaudeDiscoverySession } from "./claude-session-discovery";
import { claudeBindingIdentity } from "../provider-runtime/claude/claude-profile-config";

/** Polling needs native identities, never decorated sessions or their transcripts. */
export function listManagedClaudeDiscoverySessions(
  db: SessionStoreDatabase,
  hostId: string,
  defaultConfigDir: string,
): ManagedClaudeDiscoverySession[] {
  const rows = db
    .prepare(
      `SELECT s.id AS sessionId,
        COALESCE(NULLIF(b.adapter_session_id, ''), s.adapter_session_id) AS nativeSessionId,
        s.adapter_session_id AS observationThreadId,
        s.external_claude_background_json AS background,
        b.provider_instance_id AS providerInstanceId, b.runtime_payload AS runtimePayload
      FROM sessions s
      LEFT JOIN provider_session_bindings b ON b.session_id = s.id
      JOIN provider_instances p ON p.id = COALESCE(b.provider_instance_id, ?)
      WHERE s.host_id = ? AND COALESCE(s.placement_owner_host_id, s.host_id) = s.host_id
        AND s.runtime_adapter = 'claude-code' AND p.transport = 'claude-pty'
        AND COALESCE(NULLIF(b.adapter_session_id, ''), s.adapter_session_id) IS NOT NULL
        AND COALESCE(NULLIF(b.adapter_session_id, ''), s.adapter_session_id) != ''
      ORDER BY s.created_at DESC`,
    )
    .all(defaultInstanceIdForDriver("claude-code"), hostId) as Array<{
    sessionId: string;
    nativeSessionId: string;
    observationThreadId: string;
    background: string | null;
    providerInstanceId: string | null;
    runtimePayload: string | null;
  }>;
  return rows.flatMap(
    ({ background, providerInstanceId, runtimePayload, observationThreadId, ...session }) => {
      let nativeConfigDir: string | undefined;
      try {
        const identity = claudeBindingIdentity(
          runtimePayload ? JSON.parse(runtimePayload)?.claudeRuntime : undefined,
        );
        if (
          identity &&
          (identity.profile.hostId !== hostId || identity.profile.instanceId !== providerInstanceId)
        )
          return [];
        nativeConfigDir = identity?.configDirectory;
      } catch {
        return [];
      } // Invalid identity must never observe another account's default directory.
      let external: { configDir?: string } | undefined;
      try {
        const parsed = background ? JSON.parse(background) : undefined;
        if (parsed && typeof parsed === "object") external = parsed;
      } catch {
        // Match the session read model's tolerance of malformed stored metadata.
      }
      return [
        {
          ...session,
          ...(observationThreadId !== session.nativeSessionId ? { observationThreadId } : {}),
          configDir: external?.configDir ?? nativeConfigDir ?? defaultConfigDir,
          ...(providerInstanceId ? { providerInstanceId } : {}),
          observeTranscript: Boolean(external),
        },
      ];
    },
  );
}
