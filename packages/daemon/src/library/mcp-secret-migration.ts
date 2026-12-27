import type { AgentHarness, LibraryMcpSecretRequirement } from "@agent-canvas/shared";
import { mcpConfigFromRawForHarness } from "./mcp-definitions";
import { portableizeMcpConfig, remapMcpSecretSlots } from "./mcp-secret-bindings";
import {
  listMcpDefinitions,
  persistMcpDefinition,
  type McpRegistryDatabase,
} from "./mcp-registry-store";
import { mcpRawConfigForHarness } from "./variant-mappers";

/** One-time-compatible, idempotent conversion of legacy credential-bearing blobs. */
export function migrateMcpDefinitionSecrets(db: McpRegistryDatabase) {
  db.prepare("BEGIN IMMEDIATE").run();
  try {
    for (const definition of listMcpDefinitions(db)) {
      const rawConfigs = { ...(definition.rawConfigs ?? {}) };
      const requirements = new Map<string, LibraryMcpSecretRequirement>();
      let summary: ReturnType<typeof portableizeMcpConfig>["template"] | undefined;
      let parsedTemplates = 0;
      let changed = false;
      for (const [harnessName, raw] of Object.entries(rawConfigs)) {
        if (harnessName !== "claude" && harnessName !== "codex") continue;
        const harness = harnessName as AgentHarness;
        const config = mcpConfigFromRawForHarness(harness, raw);
        if (!config) continue;
        parsedTemplates += 1;
        const extracted = portableizeMcpConfig(config);
        const portable = Object.keys(extracted.values).length
          ? remapMcpSecretSlots(
              extracted.template,
              extracted.requirements,
              extracted.values,
              (slot) => (slot.startsWith(`${harness}:`) ? slot : `${harness}:${slot}`),
            )
          : extracted;
        const nextRaw = mcpRawConfigForHarness(harness, portable.template);
        if (nextRaw !== raw) {
          rawConfigs[harness] = nextRaw;
          changed = true;
        }
        summary ??= portable.template;
        for (const requirement of portable.requirements) {
          requirements.set(requirement.id, requirement);
        }
      }
      const nextRequirements = [
        ...(parsedTemplates
          ? requirements.values()
          : (definition.secretRequirements ?? []).values()),
      ].sort((left, right) => left.id.localeCompare(right.id));
      const safeSummary =
        summary ??
        portableizeMcpConfig({
          command: definition.command,
          args: definition.args,
          url: definition.url,
        }).template;
      if (
        JSON.stringify(nextRequirements) !== JSON.stringify(definition.secretRequirements ?? []) ||
        safeSummary.command !== definition.command ||
        JSON.stringify(safeSummary.args ?? []) !== JSON.stringify(definition.args) ||
        safeSummary.url !== definition.url
      ) {
        changed = true;
      }
      if (changed) {
        persistMcpDefinition(db, {
          ...definition,
          command: safeSummary.command,
          args: safeSummary.args ?? [],
          url: safeSummary.url,
          rawConfigs,
          templates: rawConfigs,
          secretRequirements: nextRequirements,
        });
      }
    }
    for (const value of db.prepare("SELECT * FROM library_mcp_activations").all()) {
      const row = value as Record<string, unknown>;
      const harness = String(row.harness) as AgentHarness;
      const raw = String(row.raw_config ?? "");
      const parsed = mcpConfigFromRawForHarness(harness, raw) ?? {
        command: row.command ? String(row.command) : undefined,
        args: JSON.parse(String(row.args_json ?? "[]")) as string[],
        url: row.url ? String(row.url) : undefined,
      };
      const portable = portableizeMcpConfig(parsed).template;
      db.prepare(
        `UPDATE library_mcp_activations
         SET command = ?, args_json = ?, url = ?, raw_config = ?
         WHERE id = ?`,
      ).run(
        portable.command ?? null,
        JSON.stringify(portable.args ?? []),
        portable.url ?? null,
        mcpRawConfigForHarness(harness, portable),
        row.id,
      );
    }
    for (const value of db.prepare("SELECT * FROM library_mcp_variants").all()) {
      const row = value as Record<string, unknown>;
      const portable = portableizeMcpConfig({
        command: row.command ? String(row.command) : undefined,
        args: JSON.parse(String(row.args_json ?? "[]")) as string[],
        url: row.url ? String(row.url) : undefined,
      }).template;
      db.prepare(
        "UPDATE library_mcp_variants SET command = ?, args_json = ?, url = ? WHERE id = ?",
      ).run(
        portable.command ?? null,
        JSON.stringify(portable.args ?? []),
        portable.url ?? null,
        row.id,
      );
    }
    // Old Agent Canvas builds copied adapter-owned literals into SQLite. The
    // source adapter files are not modified; only the unsafe duplicate is removed.
    db.prepare("DELETE FROM library_mcp_secret_bindings").run();
    db.prepare("COMMIT").run();
  } catch (error) {
    db.prepare("ROLLBACK").run();
    throw error;
  }
}
