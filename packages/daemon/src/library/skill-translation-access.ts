import type { LibrarySkillTranslation, LibrarySkillTranslationLink } from "@agent-canvas/shared";
import { httpError } from "../http";
import {
  listSkillTranslationLinks,
  listSkillTranslations,
  persistSkillTranslation,
  persistSkillTranslationLink,
  type SkillTranslationDatabase,
} from "./skill-translation-store";

export type SkillTranslationPatch = Partial<
  Pick<
    LibrarySkillTranslation,
    | "sessionId"
    | "status"
    | "error"
    | "completedAt"
    | "promotedAt"
    | "sourceVariantId"
    | "targetVariantId"
    | "sourceHash"
    | "targetHash"
    | "outputHash"
  >
>;

export function createSkillTranslationAccess(db: SkillTranslationDatabase, now: () => string) {
  return {
    listLinks(skillId?: string) {
      return listSkillTranslationLinks(db, skillId);
    },

    persistLink(link: LibrarySkillTranslationLink) {
      persistSkillTranslationLink(db, link);
    },

    listTranslations(skillId?: string) {
      return listSkillTranslations(db, skillId);
    },

    persistTranslation(translation: LibrarySkillTranslation) {
      persistSkillTranslation(db, translation);
    },

    updateTranslation(id: string, patch: SkillTranslationPatch) {
      const current = listSkillTranslations(db).find((translation) => translation.id === id);
      if (!current) throw httpError(404, `Unknown skill translation: ${id}`);
      const next: LibrarySkillTranslation = {
        ...current,
        ...patch,
        updatedAt: now(),
      };
      persistSkillTranslation(db, next);
      return next;
    },
  };
}
