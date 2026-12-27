import type { SchemaDatabase } from "./migrations";
import {
  isValidTransportForKind,
  type RuntimeAdapter,
  type ProviderTransport,
} from "@agent-canvas/shared";

/** Single-user cutover: replace retired profiles in place, keeping native identities. */
export function migrateProviderTransports(db: SchemaDatabase): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const profiles = db
      .prepare("SELECT id, kind, transport, config, label FROM provider_instances")
      .all() as { id: string; kind: string; transport: string; config: string; label: string }[];
    for (const profile of profiles) {
      if (
        isValidTransportForKind(
          profile.kind as RuntimeAdapter,
          profile.transport as ProviderTransport,
        )
      )
        continue;
      const transport =
        profile.kind === "claude-code"
          ? "claude-sdk"
          : profile.kind === "codex-cli"
            ? "codex-app-server"
            : undefined;
      if (!transport) {
        // No replacement harness exists for these providers. Stored session history
        // remains readable; execution fails rather than launching a different agent.
        db.prepare("DELETE FROM provider_instances WHERE id = ?").run(profile.id);
        continue;
      }
      const config = JSON.parse(profile.config) as Record<string, unknown>;
      if (profile.transport === "acp") {
        delete config.command;
        delete config.args;
        delete config.managedDirectory;
      }
      db.prepare(
        "UPDATE provider_instances SET transport = ?, config = ?, label = ? WHERE id = ?",
      ).run(
        transport,
        JSON.stringify(config),
        profile.label.replace(
          /\b(?:ACP|JSON)\b/g,
          transport === "claude-sdk" ? "SDK" : "app-server",
        ),
        profile.id,
      );
      const bindings = db
        .prepare(
          `SELECT b.session_id, b.runtime_payload, c.path FROM provider_session_bindings b
         LEFT JOIN sessions s ON s.id = b.session_id
         LEFT JOIN filesystem_contexts c ON c.id = s.context_id
         WHERE b.provider_instance_id = ?`,
        )
        .all(profile.id) as {
        session_id: string;
        runtime_payload: string | null;
        path: string | null;
      }[];
      for (const binding of bindings) {
        const payload = binding.runtime_payload ? JSON.parse(binding.runtime_payload) : {};
        payload.transport = transport;
        if (binding.path) payload.cwd = binding.path;
        db.prepare(
          "UPDATE provider_session_bindings SET runtime_payload = ? WHERE session_id = ?",
        ).run(JSON.stringify(payload), binding.session_id);
      }
    }
    db.exec(`UPDATE supervision_initiatives SET conductor_transport = 'claude-sdk'
      WHERE conductor_runtime_adapter = 'claude-code' AND conductor_transport = 'acp';
      UPDATE supervision_initiatives SET conductor_transport = 'codex-app-server'
      WHERE conductor_runtime_adapter = 'codex-cli' AND conductor_transport IN ('acp', 'codex-json');`);
    // Cached remote snapshots may still advertise retired profiles.
    db.exec("DELETE FROM fleet_bootstrap_cache");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
