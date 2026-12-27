import { join } from "node:path";
import type {
  AgentHarness,
  LibrarySkillTranslateRequest,
  LibrarySkillVariant,
} from "@agent-canvas/shared";
import type { SkillLocation } from "./local-discovery";
import { safeSkillName } from "./skill-files";
import { discoveredSkillVariant } from "./discovered-variant-sync";

export function createSkillTranslationLocationAccess({
  hostId,
  now,
  discoverLocalSkills,
  skillRootForHarness,
}: {
  hostId: string;
  now: () => string;
  discoverLocalSkills: () => SkillLocation[];
  skillRootForHarness: (
    harness: AgentHarness,
    scope: "global" | "project",
    projectPath?: string,
  ) => string;
}) {
  return {
    variantPath(variant?: LibrarySkillVariant) {
      return variant?.path?.startsWith("file:")
        ? variant.path.slice("file:".length)
        : variant?.path;
    },

    targetSkillPath(
      payloadName: string,
      targetHarness: AgentHarness,
      scope: "global" | "project",
      projectPath?: string,
    ) {
      return join(
        skillRootForHarness(targetHarness, scope, projectPath),
        safeSkillName(payloadName),
      );
    },

    chooseSourceLocation(skillId: string, request: LibrarySkillTranslateRequest) {
      const locations = discoverLocalSkills().filter((skill) => skill.skillId === skillId);
      if (!locations.length) return undefined;
      if (request.sourceVariantId) {
        return locations.find((location) => location.id === request.sourceVariantId);
      }
      return locations.find((location) => location.harness !== request.harness) ?? locations[0];
    },

    locationForVariant(variantId: string) {
      return discoverLocalSkills().find((location) => location.id === variantId);
    },

    currentVariant(location: SkillLocation) {
      return discoveredSkillVariant(hostId, location, now());
    },
  };
}
