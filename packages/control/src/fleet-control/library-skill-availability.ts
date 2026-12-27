import type { LibrarySkill } from "@agent-canvas/shared";

export function skillAvailabilityLabel(skill: LibrarySkill) {
  const variants = skill.variants;
  const global = variants.some((variant) => variant.scope === "global");
  const projects = new Set(
    variants
      .filter((variant) => variant.scope === "project")
      .map((variant) =>
        JSON.stringify([
          variant.hostId,
          variant.contextId ??
            variant.path?.replace(/\/(?:\.agents|\.claude)\/skills\/[^/]+\/?$/, "") ??
            variant.locator,
        ]),
      ),
  ).size;
  const projectLabel = projects === 1 ? "One project" : `${projects} projects`;
  return global || !projects
    ? projects
      ? `Everywhere + ${projectLabel.toLowerCase()}`
      : "Everywhere"
    : projectLabel;
}
