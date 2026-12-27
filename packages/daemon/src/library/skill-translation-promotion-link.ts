import type {
  LibrarySkillTranslation,
  LibrarySkillTranslationLink,
  LibrarySkillVariant,
} from "@agent-canvas/shared";
import { stableId } from "../system/ids";

export function persistPromotedSkillTranslationLink({
  hostId,
  translation,
  sourceVariant,
  targetVariant,
  existingLink,
  now,
  persistSkillTranslationLink,
}: {
  hostId: string;
  translation: LibrarySkillTranslation;
  sourceVariant: LibrarySkillVariant;
  targetVariant: LibrarySkillVariant;
  existingLink?: LibrarySkillTranslationLink;
  now: () => string;
  persistSkillTranslationLink: (link: LibrarySkillTranslationLink) => void;
}) {
  const timestamp = now();
  const sourceBaseline =
    existingLink?.sourceVariantId === targetVariant.id ? targetVariant.hash : sourceVariant.hash;
  const targetBaseline =
    existingLink?.targetVariantId === sourceVariant.id ? sourceVariant.hash : targetVariant.hash;
  persistSkillTranslationLink({
    id:
      existingLink?.id ??
      stableId(
        `skill-translation-link:${translation.skillId}:${sourceVariant.id}:${targetVariant.id}`,
      ),
    skillId: translation.skillId,
    sourceVariantId: existingLink?.sourceVariantId ?? sourceVariant.id,
    targetVariantId: existingLink?.targetVariantId ?? targetVariant.id,
    sourceHarness: existingLink?.sourceHarness ?? sourceVariant.harness,
    targetHarness: existingLink?.targetHarness ?? targetVariant.harness,
    hostId,
    sourceBaselineHash: sourceBaseline,
    targetBaselineHash: targetBaseline,
    lastTranslationId: translation.id,
    status: "clean",
    createdAt: existingLink?.createdAt ?? timestamp,
    updatedAt: timestamp,
  });
}
