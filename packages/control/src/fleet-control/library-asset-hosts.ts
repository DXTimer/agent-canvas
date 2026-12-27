import type { LibraryManagedSkill, LibraryMcp, LibraryPreset } from "@agent-canvas/shared";
import type { Skill } from "../data/library";

export function managedSkillForCatalog(skill: Skill, managedSkills: LibraryManagedSkill[]) {
  const catalogHostIds = new Set([
    ...skill.variants.map((variant) => variant.hostId),
    ...Object.keys(skill.nodes),
  ]);
  const candidates = managedSkills.filter(
    (candidate) => candidate.skillId === skill.id && catalogHostIds.has(candidate.ownerHostId),
  );
  return (
    candidates.find((candidate) =>
      skill.variants.some((variant) => variant.hash === candidate.revision),
    ) ?? candidates[0]
  );
}

export function compatiblePresetHostIds(
  preset: LibraryPreset,
  managedSkills: LibraryManagedSkill[],
  mcps: LibraryMcp[],
) {
  let compatible: Set<string> | undefined;
  for (const item of preset.items) {
    const hostIds =
      item.kind === "skill"
        ? managedSkills
            .filter((asset) => asset.id === item.assetId)
            .map((asset) => asset.ownerHostId)
        : (() => {
            const mcp = mcps.find((candidate) => candidate.id === item.assetId);
            const fleetHosts = Object.keys(mcp?.nodes ?? {});
            return fleetHosts.length ? fleetHosts : (mcp?.definitionHostIds ?? []);
          })();
    if (!hostIds.length) return [];
    const available = new Set(hostIds);
    compatible = compatible
      ? new Set([...compatible].filter((hostId) => available.has(hostId)))
      : available;
    if (!compatible.size) return [];
  }
  return [...(compatible ?? [])].sort();
}
