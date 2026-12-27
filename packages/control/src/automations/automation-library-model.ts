import type {
  LibraryAssetRef,
  LibraryManagedSkill,
  LibraryMcp,
  LibraryPreset,
  RuntimeAdapter,
  SessionLaunchOptions,
} from "@agent-canvas/shared";
import {
  buildComposerLibraryOptions,
  harnessForRuntimeAdapter,
} from "../fleet-control/composer-library-model";

export type AutomationLibraryAsset = {
  item: LibraryAssetRef;
  name: string;
  description: string;
  unavailable?: string;
};

export function automationLibraryAssets({
  hostId,
  runtimeAdapter,
  managedSkills,
  mcps,
}: {
  hostId: string;
  runtimeAdapter: RuntimeAdapter;
  managedSkills: LibraryManagedSkill[];
  mcps: LibraryMcp[];
}): AutomationLibraryAsset[] {
  const availableMcps = new Map(
    buildComposerLibraryOptions({ hostId, runtimeAdapter, mcps }).map((option) => [
      option.assetId,
      option,
    ]),
  );
  return [
    ...managedSkills.map((skill) => ({
      item: { kind: "skill" as const, assetId: skill.id },
      name: skill.name,
      description: skill.desc,
      ...(skill.ownerHostId !== hostId
        ? { unavailable: "Import this skill in Library on the selected host." }
        : {}),
    })),
    ...mcps.map((mcp) => {
      const option = availableMcps.get(mcp.id);
      const unavailable = !option
        ? mcp.status === "invalid" || mcp.status === "yanked"
          ? "This server definition needs attention in Library."
          : "Unavailable for this host or provider. Check its setup in Library."
        : !option.ready
          ? option.missingSecrets
            ? `Bind ${option.missingSecrets} required secret${option.missingSecrets === 1 ? "" : "s"} on this host in Library.`
            : "This server needs setup on the selected host in Library."
          : undefined;
      return {
        item: { kind: "mcp" as const, assetId: mcp.id },
        name: mcp.name,
        description: mcp.desc,
        unavailable,
      };
    }),
  ].sort((a, b) => a.name.localeCompare(b.name));
}

export function sameAutomationAsset(a: LibraryAssetRef, b: LibraryAssetRef) {
  return a.kind === b.kind && a.assetId === b.assetId;
}

export function automationLibrarySelection(
  items: LibraryAssetRef[],
  assets: AutomationLibraryAsset[],
) {
  return items.map(
    (item) =>
      assets.find((asset) => sameAutomationAsset(asset.item, item)) ?? {
        item,
        name: item.assetId,
        description: "",
        unavailable:
          "This attachment is no longer in Library. Remove it or restore it before saving.",
      },
  );
}

export function automationBundleIssue(
  preset: LibraryPreset,
  assets: AutomationLibraryAsset[],
  runtimeAdapter: RuntimeAdapter,
) {
  if (preset.target?.harness && preset.target.harness !== harnessForRuntimeAdapter(runtimeAdapter))
    return `Choose a ${preset.target.harness === "claude" ? "Claude" : "Codex"} profile to use this bundle.`;
  if (!preset.items.length) return "This bundle is empty. Add assets in Library first.";
  const unavailable = automationLibrarySelection(preset.items, assets).find(
    (asset) => asset.unavailable,
  );
  return unavailable ? `${unavailable.name}: ${unavailable.unavailable}` : undefined;
}

/** Reset provider settings without silently dropping the user's attachment choices. */
export function automationOptionsForTargetChange(
  options: SessionLaunchOptions,
): SessionLaunchOptions {
  return options.libraryOverlay ? { libraryOverlay: options.libraryOverlay } : {};
}

export function automationSkillInstruction(name: string) {
  return `Use the ${name} skill for this run.`;
}
