import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  FilesystemContextRecord,
  LibraryActionResponse,
  LibrarySkillTranslation,
  LibrarySkillTranslationLink,
  LibrarySkillTranslationLinkSyncRequest,
  LibrarySkillVariant,
  StartSessionRequest,
  StartSessionResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import type { SkillLocation } from "./local-discovery";
import { copyDirectoryContents, directorySha } from "./skill-files";
import type { SkillTranslationPatch } from "./skill-translation-access";
import { createSkillTranslationCreateAction } from "./skill-translation-create-action";
import type { createSkillTranslationLocationAccess } from "./skill-translation-locations";
import { persistPromotedSkillTranslationLink } from "./skill-translation-promotion-link";

type SkillTranslationLocations = ReturnType<typeof createSkillTranslationLocationAccess>;

export function createSkillTranslationLocalActions({
  hostId,
  dataDir,
  now,
  locations,
  discoverLocalSkills,
  upsertSkillVariantsFromLocations,
  persistSkillVariant,
  listLocalSkillTranslations,
  persistSkillTranslation,
  updateSkillTranslation,
  listLocalSkillTranslationLinks,
  persistSkillTranslationLink,
  refreshSkillTranslationLinkStatuses,
  updateDerivedSkillTranslationStatuses,
  persistContext,
  createLocalSession,
  fleetLibrary,
}: {
  hostId: string;
  dataDir: string;
  now: () => string;
  locations: SkillTranslationLocations;
  discoverLocalSkills: () => SkillLocation[];
  upsertSkillVariantsFromLocations: (
    locations: SkillLocation[],
    seenAt?: string,
  ) => LibrarySkillVariant[];
  persistSkillVariant: (variant: LibrarySkillVariant) => void;
  listLocalSkillTranslations: (skillId?: string) => LibrarySkillTranslation[];
  persistSkillTranslation: (translation: LibrarySkillTranslation) => void;
  updateSkillTranslation: (id: string, patch: SkillTranslationPatch) => LibrarySkillTranslation;
  listLocalSkillTranslationLinks: (skillId?: string) => LibrarySkillTranslationLink[];
  persistSkillTranslationLink: (link: LibrarySkillTranslationLink) => void;
  refreshSkillTranslationLinkStatuses: (
    variants: LibrarySkillVariant[],
  ) => LibrarySkillTranslationLink[];
  updateDerivedSkillTranslationStatuses: () => void;
  persistContext: (context: FilesystemContextRecord) => void;
  createLocalSession: (request: StartSessionRequest) => Promise<StartSessionResponse>;
  fleetLibrary: () => Promise<LibraryActionResponse["library"]>;
}) {
  const createTranslation = createSkillTranslationCreateAction({
    hostId,
    dataDir,
    now,
    locations,
    discoverLocalSkills,
    upsertSkillVariantsFromLocations,
    persistSkillVariant,
    persistSkillTranslation,
    updateSkillTranslation,
    persistContext,
    createLocalSession,
    fleetLibrary,
  });

  const promoteTranslation = async (translationId: string): Promise<LibraryActionResponse> => {
    updateDerivedSkillTranslationStatuses();
    const translation = listLocalSkillTranslations().find(
      (candidate) => candidate.id === translationId,
    );
    if (!translation) throw httpError(404, `Unknown skill translation: ${translationId}`);
    if (translation.status !== "review_ready") {
      throw httpError(400, `Translation is not ready for promotion: ${translation.status}`);
    }
    if (!existsSync(join(translation.stagingPath, "SKILL.md"))) {
      const failed = updateSkillTranslation(translation.id, {
        status: "failed",
        error: "Cannot promote translation because staging SKILL.md is missing.",
        completedAt: now(),
      });
      return { library: await fleetLibrary(), translation: failed };
    }
    copyDirectoryContents(translation.stagingPath, translation.targetPath);
    const outputHash = directorySha(translation.targetPath);
    const currentLocations = discoverLocalSkills();
    const currentVariants = upsertSkillVariantsFromLocations(currentLocations);
    const targetVariant =
      currentVariants.find((variant) => variant.path === translation.targetPath) ??
      currentVariants.find(
        (variant) =>
          variant.skillId === translation.skillId &&
          variant.harness === translation.targetHarness &&
          variant.hash === outputHash,
      );
    const sourceVariant =
      (translation.sourceVariantId
        ? currentVariants.find((variant) => variant.id === translation.sourceVariantId)
        : undefined) ??
      currentVariants.find(
        (variant) =>
          variant.skillId === translation.skillId &&
          variant.harness === translation.sourceHarness &&
          variant.path === translation.sourcePath,
      );
    const promoted = updateSkillTranslation(translation.id, {
      sourceVariantId: sourceVariant?.id ?? translation.sourceVariantId,
      targetVariantId: targetVariant?.id ?? translation.targetVariantId,
      sourceHash: sourceVariant?.hash ?? translation.sourceHash,
      targetHash: targetVariant?.hash ?? outputHash,
      outputHash,
      status: "promoted",
      promotedAt: now(),
    });
    if (sourceVariant && targetVariant) {
      const existingLink = listLocalSkillTranslationLinks(translation.skillId).find(
        (link) =>
          (link.sourceVariantId === sourceVariant.id &&
            link.targetVariantId === targetVariant.id) ||
          (link.sourceVariantId === targetVariant.id && link.targetVariantId === sourceVariant.id),
      );
      persistPromotedSkillTranslationLink({
        hostId,
        translation: promoted,
        sourceVariant,
        targetVariant,
        existingLink,
        now,
        persistSkillTranslationLink,
      });
    }
    return { library: await fleetLibrary(), translation: promoted };
  };

  const syncTranslationLink = async (
    linkId: string,
    request: LibrarySkillTranslationLinkSyncRequest = {},
  ): Promise<LibraryActionResponse> => {
    const currentLocations = discoverLocalSkills();
    const currentVariants = upsertSkillVariantsFromLocations(currentLocations);
    const refreshedLinks = refreshSkillTranslationLinkStatuses(currentVariants);
    const link = refreshedLinks.find((candidate) => candidate.id === linkId);
    if (!link) throw httpError(404, `Unknown skill translation link: ${linkId}`);
    if (link.status === "clean") {
      throw httpError(400, "Translation link is already in sync.");
    }
    const sourceVariant =
      (request.sourceVariantId
        ? currentVariants.find((variant) => variant.id === request.sourceVariantId)
        : undefined) ??
      (link.status === "target_changed"
        ? currentVariants.find((variant) => variant.id === link.targetVariantId)
        : currentVariants.find((variant) => variant.id === link.sourceVariantId));
    const targetVariant =
      (request.targetVariantId
        ? currentVariants.find((variant) => variant.id === request.targetVariantId)
        : undefined) ??
      (sourceVariant?.id === link.targetVariantId
        ? currentVariants.find((variant) => variant.id === link.sourceVariantId)
        : currentVariants.find((variant) => variant.id === link.targetVariantId));
    if (!sourceVariant) {
      throw httpError(400, "Translation source variant is no longer available.");
    }
    if (!targetVariant) {
      throw httpError(400, "Translation target variant is no longer available.");
    }
    const sourceLocation = locations.locationForVariant(sourceVariant.id);
    if (!sourceLocation) {
      throw httpError(400, "Translation source variant does not have a local filesystem path.");
    }
    return createTranslation(link.skillId, {
      harness: targetVariant.harness,
      sourceVariantId: sourceVariant.id,
      targetVariantId: targetVariant.id,
    });
  };

  return {
    createTranslation,
    promoteTranslation,
    syncTranslationLink,
  };
}
