import type {
  HostRecord,
  LibraryActionResponse,
  LibrarySkillTranslationLinkSyncRequest,
  LibrarySkillTranslateRequest,
  LibrarySnapshotResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

export function createSkillTranslationActionRouter({
  hasLocalSource,
  hasLocalTranslation,
  hasLocalTranslationLink,
  createLocalTranslation,
  promoteLocalTranslation,
  syncLocalTranslationLink,
  remoteHostForLibrarySkill,
  remoteHostForSkillTranslation,
  remoteHostForSkillTranslationLink,
  fetchSignedJson,
  fleetLibrary,
}: {
  hasLocalSource: (skillId: string, request: LibrarySkillTranslateRequest) => boolean;
  hasLocalTranslation: (translationId: string) => boolean;
  hasLocalTranslationLink: (linkId: string) => boolean;
  createLocalTranslation: (
    skillId: string,
    request: LibrarySkillTranslateRequest,
  ) => Promise<LibraryActionResponse>;
  promoteLocalTranslation: (translationId: string) => Promise<LibraryActionResponse>;
  syncLocalTranslationLink: (
    linkId: string,
    request?: LibrarySkillTranslationLinkSyncRequest,
  ) => Promise<LibraryActionResponse>;
  remoteHostForLibrarySkill: (skillId: string) => Promise<HostRecord | null>;
  remoteHostForSkillTranslation: (translationId: string) => Promise<HostRecord | null>;
  remoteHostForSkillTranslationLink: (linkId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  fleetLibrary: () => Promise<LibrarySnapshotResponse>;
}) {
  const translateSkill = async (
    skillId: string,
    request: LibrarySkillTranslateRequest,
  ): Promise<LibraryActionResponse> => {
    if (hasLocalSource(skillId, request)) {
      return createLocalTranslation(skillId, request);
    }
    const remote = await remoteHostForLibrarySkill(skillId);
    if (!remote) throw httpError(404, `Unknown skill: ${skillId}`);
    await fetchSignedJson<LibraryActionResponse>(
      remote,
      `${remote.address}/api/library/skills/${encodeURIComponent(skillId)}/translate`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
    return { library: await fleetLibrary() };
  };

  const promoteTranslation = async (translationId: string): Promise<LibraryActionResponse> => {
    if (hasLocalTranslation(translationId)) {
      return promoteLocalTranslation(translationId);
    }
    const remote = await remoteHostForSkillTranslation(translationId);
    if (!remote) throw httpError(404, `Unknown skill translation: ${translationId}`);
    await fetchSignedJson<LibraryActionResponse>(
      remote,
      `${remote.address}/api/library/skill-translations/${encodeURIComponent(translationId)}/promote`,
      30_000,
      { method: "POST" },
    );
    return { library: await fleetLibrary() };
  };

  const syncTranslationLink = async (
    linkId: string,
    request: LibrarySkillTranslationLinkSyncRequest = {},
  ): Promise<LibraryActionResponse> => {
    if (hasLocalTranslationLink(linkId)) {
      return syncLocalTranslationLink(linkId, request);
    }
    const remote = await remoteHostForSkillTranslationLink(linkId);
    if (!remote) throw httpError(404, `Unknown skill translation link: ${linkId}`);
    await fetchSignedJson<LibraryActionResponse>(
      remote,
      `${remote.address}/api/library/skill-translation-links/${encodeURIComponent(linkId)}/sync`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
    return { library: await fleetLibrary() };
  };

  return { translateSkill, promoteTranslation, syncTranslationLink };
}
