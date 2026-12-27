import type { AgentHarness, LibrarySkill } from "@agent-canvas/shared";
import { uniqById } from "../system/collections";

export function skillContentCatalogId(skillId: string, hash: string) {
  return `skill-content:${encodeURIComponent(skillId)}:${hash}`;
}

/** Content owns the catalog identity; variants retain the exact actionable locations. */
export function mergeSkillCatalog(skills: LibrarySkill[]): LibrarySkill[] {
  const catalog = new Map<string, LibrarySkill>();
  for (const skill of skills) {
    const variants = skill.variants ?? [];
    const firstVariant = variants[0];
    const placementId =
      skill.catalogId ??
      [
        firstVariant?.hostId ?? Object.keys(skill.nodes)[0] ?? "unknown",
        skill.scope,
        skill.scope === "global"
          ? "global"
          : (firstVariant?.contextId ?? firstVariant?.path ?? "project"),
        skill.id,
      ].join(":");
    const groups = new Map<string, typeof variants>();
    // Older daemons without fingerprints cannot establish content equivalence.
    if (!variants.length || variants.some((variant) => !variant.hash)) {
      groups.set(placementId, variants);
    } else {
      for (const variant of variants) {
        const id = skillContentCatalogId(skill.id, variant.hash);
        groups.set(id, [...(groups.get(id) ?? []), variant]);
      }
    }
    for (const [catalogId, group] of groups) {
      const ids = new Set(group.map((variant) => variant.id));
      const links = (skill.translationLinks ?? []).filter(
        (link) => !group.length || ids.has(link.sourceVariantId) || ids.has(link.targetVariantId),
      );
      const harnesses = group.length
        ? [...new Set(group.map((variant) => variant.harness))]
        : [...skill.harnesses];
      const item: LibrarySkill = {
        ...skill,
        catalogId,
        scope: group.length
          ? group.some((variant) => variant.scope === "project")
            ? "project"
            : "global"
          : skill.scope,
        version: group[0]?.version ?? skill.version,
        files: [...(group[0]?.files ?? skill.files)],
        harnesses,
        translatable: [],
        variants: [...group],
        nodes: Object.fromEntries(
          Object.entries(skill.nodes)
            .filter(
              ([hostId]) => !group.length || group.some((variant) => variant.hostId === hostId),
            )
            .map(([hostId, node]) => [hostId, { ...node }]),
        ),
        versions: group.length
          ? [...new Set(group.map((variant) => variant.version))].map(
              (ver) => skill.versions.find((version) => version.ver === ver) ?? { ver, pass: null },
            )
          : [...skill.versions],
        presets: [...skill.presets],
        translationLinks: links,
        translations: (skill.translations ?? []).filter(
          (translation) =>
            !group.length || !translation.sourceVariantId || ids.has(translation.sourceVariantId),
        ),
      };
      const existing = catalog.get(catalogId);
      if (existing) {
        existing.variants = uniqById([...existing.variants, ...item.variants]);
        existing.harnesses = [...new Set([...existing.harnesses, ...item.harnesses])];
        existing.scope =
          existing.scope === "project" || item.scope === "project" ? "project" : "global";
        for (const [hostId, node] of Object.entries(item.nodes)) {
          if (existing.nodes[hostId]?.state !== "drift") existing.nodes[hostId] = node;
        }
        existing.versions = [
          ...existing.versions,
          ...item.versions.filter(
            (version) => !existing.versions.some((value) => value.ver === version.ver),
          ),
        ];
        existing.presets = [...new Set([...existing.presets, ...item.presets])];
        existing.translationLinks = uniqById([
          ...existing.translationLinks,
          ...item.translationLinks,
        ]);
        existing.translations = uniqById([...existing.translations, ...item.translations]);
      } else {
        catalog.set(catalogId, item);
      }
    }
  }
  for (const skill of catalog.values()) {
    skill.harnesses.sort();
    skill.translatable = (["claude", "codex"] as AgentHarness[]).filter(
      (harness) => !skill.harnesses.includes(harness),
    );
    skill.variants.sort((a, b) => a.id.localeCompare(b.id));
    skill.translationLinks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    skill.translations.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  return [...catalog.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.catalogId.localeCompare(b.catalogId),
  );
}
