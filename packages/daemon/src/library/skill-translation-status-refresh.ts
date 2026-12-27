import type { LibrarySkillTranslation, SessionRecord } from "@agent-canvas/shared";

type SkillTranslationStatusPatch = Partial<
  Pick<LibrarySkillTranslation, "status" | "error" | "completedAt">
>;

export function refreshDerivedSkillTranslationStatuses({
  translations,
  getSession,
  stagingSkillExists,
  updateTranslation,
  now,
}: {
  translations: LibrarySkillTranslation[];
  getSession: (sessionId: string) => SessionRecord | undefined;
  stagingSkillExists: (translation: LibrarySkillTranslation) => boolean;
  updateTranslation: (
    translationId: string,
    patch: SkillTranslationStatusPatch,
  ) => LibrarySkillTranslation;
  now: () => string;
}) {
  for (const translation of translations) {
    if (!["queued", "running"].includes(translation.status) || !translation.sessionId) continue;
    const session = getSession(translation.sessionId);
    if (!session) continue;
    if (session.status === "failed" || session.status === "stopped") {
      updateTranslation(translation.id, {
        status: "failed",
        error: `Translation session ${session.status}.`,
        completedAt: now(),
      });
      continue;
    }
    if (session.status === "finished") {
      if (stagingSkillExists(translation)) {
        updateTranslation(translation.id, { status: "review_ready", completedAt: now() });
      } else {
        updateTranslation(translation.id, {
          status: "failed",
          error: "Translation session finished without producing SKILL.md in staging.",
          completedAt: now(),
        });
      }
    }
  }
}
