import type {
  LibraryActionResponse,
  LibraryManagedSkill,
  LibrarySkillImportRequest,
  LibrarySnapshotResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { stableId } from "../system/ids";
import type { SkillLocation } from "./local-discovery";
import { skillPayloadFromLocation } from "./local-discovery";
import { writeManagedSkillPayload } from "./managed-skill-files";
import { readManagedSkillPayload } from "./managed-skill-files";

type ManagedSkillRegistry = {
  get: (skillId: string) => LibraryManagedSkill | undefined;
  persist: (skill: LibraryManagedSkill) => void;
};

export function createManagedSkillActions({
  hostId,
  dataDir,
  now,
  registry,
  discoverLocalSkills,
  fleetLibrary,
  removeSkillLocation,
}: {
  hostId: string;
  dataDir: string;
  now: () => string;
  registry: ManagedSkillRegistry;
  discoverLocalSkills: () => SkillLocation[];
  fleetLibrary: () => Promise<LibrarySnapshotResponse>;
  removeSkillLocation: (location: SkillLocation) => boolean;
}) {
  async function importSkill(
    skillId: string,
    request: LibrarySkillImportRequest,
  ): Promise<LibraryActionResponse> {
    if (!request.sourceVariantId) throw httpError(400, "A source skill placement is required.");
    const source = discoverLocalSkills().find(
      (location) => location.skillId === skillId && location.id === request.sourceVariantId,
    );
    if (!source) throw httpError(404, `Unknown skill source: ${request.sourceVariantId}`);

    const existing = registry.get(skillId);
    if (existing && existing.revision !== source.sha && !request.replace) {
      throw httpError(
        409,
        `A different revision of ${source.name} is already managed. Confirm replacement first.`,
      );
    }

    const timestamp = now();
    const managedSkill: LibraryManagedSkill = {
      id: existing?.id ?? stableId(`managed-skill:${hostId}:${skillId}`),
      skillId,
      name: source.name,
      desc: source.desc,
      revision: source.sha,
      files: source.files,
      ownerHostId: hostId,
      sourceVariantIds: [...new Set([...(existing?.sourceVariantIds ?? []), source.id])],
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };

    if (!existing || existing.revision !== source.sha || request.removeSource) {
      writeManagedSkillPayload({
        dataDir,
        assetId: managedSkill.id,
        payload: skillPayloadFromLocation(source),
        replace: Boolean(existing) || Boolean(request.replace) || Boolean(request.removeSource),
      });
    }
    registry.persist(managedSkill);
    if (request.removeSource) {
      const stored = readManagedSkillPayload(dataDir, managedSkill);
      const sourcePayload = skillPayloadFromLocation(source);
      const storedFiles = new Map(stored.files.map((file) => [file.path, file.content]));
      const verified =
        stored.files.length === sourcePayload.files.length &&
        sourcePayload.files.every((file) => storedFiles.get(file.path) === file.content);
      if (!verified) {
        throw httpError(500, "Managed skill verification failed; the source placement was kept.");
      }
      if (!removeSkillLocation(source)) {
        throw httpError(409, "The verified source placement disappeared before it was removed.");
      }
    }
    return { library: await fleetLibrary(), managedSkill };
  }

  return { importSkill };
}
