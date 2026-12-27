import type {
  AgentHarness,
  LibraryAssetRef,
  LibraryManagedSkill,
  LibraryMcp,
  LibraryPreset,
  RuntimeAdapter,
} from "@agent-canvas/shared";

/**
 * A Library MCP definition offered in the composer's attach picker.
 *
 * Distinct from `ComposerSourceOption`: a source attaches a credentialed
 * INTEGRATION instance (`cLiveSources` -> a capability grant the daemon mints),
 * while this attaches a Library MCP DEFINITION (`cLibraryOverlay.items` -> the
 * per-session plugin overlay the harness loads via `--plugin-dir`). They share
 * one picker because from the composer they are the same gesture, and they end
 * up in the same place anyway — a live source appends its MCP definition to the
 * overlay at launch (`library-overlay-preparation.ts`).
 */
export type ComposerLibraryOption = {
  assetId: string;
  label: string;
  description: string;
  /** False when this host has no value bound for a secret the server needs. */
  ready: boolean;
  missingSecrets: number;
};

export function harnessForRuntimeAdapter(adapter: RuntimeAdapter): AgentHarness | undefined {
  if (adapter === "claude-code") return "claude";
  if (adapter === "codex-cli") return "codex";
  return undefined;
}

/**
 * Hosts that can actually materialize this MCP — the same rule
 * `compatiblePresetHostIds` applies, kept in step with it deliberately: fleet
 * nodes when the definition has been distributed, otherwise the hosts whose
 * local registry still holds it.
 */
function mcpHostIds(mcp: LibraryMcp): string[] {
  const fleetHosts = Object.keys(mcp.nodes ?? {});
  return fleetHosts.length ? fleetHosts : (mcp.definitionHostIds ?? []);
}

/**
 * A definition that cannot produce a working server is not worth offering.
 * `yanked` and `invalid` are exactly that; `registry_only` is not — it means
 * "known but not activated anywhere", which is the normal state for an MCP a
 * user wants to try in one session without installing it fleet-wide, and is
 * precisely the case this picker exists to serve.
 */
function offerable(mcp: LibraryMcp) {
  return mcp.status !== "yanked" && mcp.status !== "invalid";
}

export function buildComposerLibraryOptions({
  mcps,
  hostId,
  runtimeAdapter,
}: {
  mcps: LibraryMcp[];
  hostId?: string;
  runtimeAdapter: RuntimeAdapter;
}): ComposerLibraryOption[] {
  const harness = harnessForRuntimeAdapter(runtimeAdapter);
  if (!harness) return [];
  return mcps
    .filter(
      (mcp) =>
        offerable(mcp) &&
        (mcp.harnesses.includes(harness) || (mcp.status === "registry_only" && !!mcp.definition)),
    )
    .filter((mcp) => !hostId || mcpHostIds(mcp).includes(hostId))
    .map((mcp) => {
      const readiness = hostId ? mcp.readiness?.[hostId] : undefined;
      return {
        assetId: mcp.id,
        label: mcp.name,
        description: mcp.desc,
        ready: readiness ? readiness.state === "ready" : true,
        missingSecrets: readiness?.missing.length ?? 0,
      };
    })
    .sort((left, right) => left.label.localeCompare(right.label));
}

/** A bundle offered in the picker: attaching it attaches all of its items. */
export type ComposerBundleOption = {
  presetId: string;
  label: string;
  description: string;
};

export function buildComposerBundleOptions({
  presets,
  attached,
  runtimeAdapter,
}: {
  presets: LibraryPreset[];
  attached: LibraryAssetRef[];
  runtimeAdapter: RuntimeAdapter;
}): ComposerBundleOption[] {
  const harness = harnessForRuntimeAdapter(runtimeAdapter);
  if (!harness) return [];
  const taken = new Set(attached.map((item) => `${item.kind}:${item.assetId}`));
  return presets
    .filter((preset) => !preset.target?.harness || preset.target.harness === harness)
    .filter((preset) => preset.items.some((item) => !taken.has(`${item.kind}:${item.assetId}`)))
    .map((preset) => {
      const skills = preset.items.filter((item) => item.kind === "skill").length;
      const mcps = preset.items.length - skills;
      return {
        presetId: preset.id,
        label: preset.name,
        description: [
          skills ? `${skills} skill${skills === 1 ? "" : "s"}` : "",
          mcps ? `${mcps} MCP server${mcps === 1 ? "" : "s"}` : "",
        ]
          .filter(Boolean)
          .join(" · "),
      };
    })
    .sort((left, right) => left.label.localeCompare(right.label));
}

export function filterComposerLibraryOptions(
  options: ComposerLibraryOption[],
  query: string,
  attached: LibraryAssetRef[],
): ComposerLibraryOption[] {
  const taken = new Set(attached.filter((item) => item.kind === "mcp").map((item) => item.assetId));
  const normalized = query.trim().toLowerCase();
  return options
    .filter((option) => !taken.has(option.assetId))
    .map((option) => ({ option, score: libraryOptionScore(option, normalized) }))
    .filter(({ score }) => !normalized || score > 0)
    .sort(
      (left, right) =>
        right.score - left.score || left.option.label.localeCompare(right.option.label),
    )
    .map(({ option }) => option);
}

function libraryOptionScore(option: ComposerLibraryOption, query: string) {
  if (!query) return 1;
  const label = option.label.toLowerCase();
  if (label === query) return 100;
  if (label.startsWith(query)) return 50;
  if (label.includes(query)) return 20;
  return option.description.toLowerCase().includes(query) ? 5 : 0;
}

/**
 * Display labels for whatever is already attached, including asset kinds the
 * picker itself does not offer. A skill can reach the overlay from the Library
 * skill page, and a chip reading `sk_01H8…` instead of "changelog" would be
 * worse than no chip at all.
 */
export function composerLibraryItemLabels({
  mcps,
  managedSkills,
}: {
  mcps: LibraryMcp[];
  managedSkills: LibraryManagedSkill[];
}): (item: LibraryAssetRef) => string {
  const mcpNames = new Map(mcps.map((mcp) => [mcp.id, mcp.name]));
  const skillNames = new Map(managedSkills.map((skill) => [skill.id, skill.name]));
  return (item) =>
    (item.kind === "mcp" ? mcpNames.get(item.assetId) : skillNames.get(item.assetId)) ??
    item.assetId;
}
