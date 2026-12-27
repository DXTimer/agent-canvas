import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  FilesystemContextRecord,
  LibraryActionResponse,
  LibrarySkillTranslation,
  LibrarySkillTranslateRequest,
  LibrarySkillVariant,
  StartSessionRequest,
  StartSessionResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { stableId } from "../system/ids";
import type { SkillLocation } from "./local-discovery";
import { copyDirectoryContents } from "./skill-files";
import type { SkillTranslationPatch } from "./skill-translation-access";
import type { createSkillTranslationLocationAccess } from "./skill-translation-locations";
import { buildSkillTranslationPrompt } from "./skill-translation-prompt";
import { runtimeAdapterForHarness } from "./variant-mappers";

type SkillTranslationLocations = ReturnType<typeof createSkillTranslationLocationAccess>;

export function createSkillTranslationCreateAction({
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
  persistSkillTranslation: (translation: LibrarySkillTranslation) => void;
  updateSkillTranslation: (id: string, patch: SkillTranslationPatch) => LibrarySkillTranslation;
  persistContext: (context: FilesystemContextRecord) => void;
  createLocalSession: (request: StartSessionRequest) => Promise<StartSessionResponse>;
  fleetLibrary: () => Promise<LibraryActionResponse["library"]>;
}) {
  const createTranslationContext = (
    jobId: string,
    stagingPath: string,
  ): FilesystemContextRecord => {
    const timestamp = now();
    const context: FilesystemContextRecord = {
      id: stableId(`context:${hostId}:library-translation:${jobId}`),
      hostId,
      path: stagingPath,
      type: "controlled_workspace",
      label: `skill-translation-${jobId.slice(0, 8)}`,
      createdAt: timestamp,
      lastUsedAt: timestamp,
    };
    persistContext(context);
    return context;
  };

  return async function createTranslation(
    skillId: string,
    request: LibrarySkillTranslateRequest,
  ): Promise<LibraryActionResponse> {
    const source = locations.chooseSourceLocation(skillId, request);
    if (!source) throw httpError(404, `Unknown skill: ${skillId}`);
    if (source.harness === request.harness) {
      throw httpError(400, `Skill already has only the target harness: ${request.harness}`);
    }
    const currentVariants = upsertSkillVariantsFromLocations(discoverLocalSkills());
    const sourceVariant = locations.currentVariant(source);
    persistSkillVariant(sourceVariant);
    const targetVariant = request.targetVariantId
      ? currentVariants.find((variant) => variant.id === request.targetVariantId)
      : currentVariants.find(
          (variant) =>
            variant.harness === request.harness &&
            variant.hostId === hostId &&
            variant.scope === source.scope &&
            (!source.projectPath || variant.path?.startsWith(source.projectPath)),
        );
    const runtimeAdapter = runtimeAdapterForHarness(request.harness);
    const timestamp = now();
    const jobId = randomUUID();
    const stagingPath = join(dataDir, "library", "translations", jobId);
    copyDirectoryContents(source.dir, stagingPath);
    const context = createTranslationContext(jobId, stagingPath);
    const targetPath =
      locations.variantPath(targetVariant) ??
      locations.targetSkillPath(source.name, request.harness, source.scope, source.projectPath);
    const translation: LibrarySkillTranslation = {
      id: jobId,
      skillId,
      sourceHarness: source.harness,
      targetHarness: request.harness,
      sourceVariantId: sourceVariant.id,
      targetVariantId: targetVariant?.id,
      hostId,
      contextId: context.id,
      sourcePath: source.dir,
      stagingPath,
      targetPath,
      sourceHash: sourceVariant.hash,
      targetHash: targetVariant?.hash,
      status: "queued",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    persistSkillTranslation(translation);
    try {
      const response = await createLocalSession({
        contextId: context.id,
        runtimeAdapter,
        title: `Translate ${source.name} for ${request.harness}`,
        mode: runtimeAdapter === "codex-cli" ? "batch" : "real",
        prompt: buildSkillTranslationPrompt({
          skillName: source.name,
          sourceHarness: source.harness,
          targetHarness: request.harness,
          sourcePath: source.dir,
          stagingPath,
          targetPath,
          existingTargetPath: locations.variantPath(targetVariant),
        }),
      });
      const next = updateSkillTranslation(jobId, {
        sessionId: response.session.id,
        status: "running",
      });
      return { library: await fleetLibrary(), translation: next };
    } catch (error) {
      const failed = updateSkillTranslation(jobId, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        completedAt: now(),
      });
      return { library: await fleetLibrary(), translation: failed };
    }
  };
}
