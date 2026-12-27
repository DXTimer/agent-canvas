import type { HostRecord, LibrarySnapshotResponse } from "@agent-canvas/shared";
import {
  remoteHostForLibrarySkill as findRemoteHostForLibrarySkill,
  remoteHostForSkillTranslation as findRemoteHostForSkillTranslation,
  remoteHostForSkillTranslationLink as findRemoteHostForSkillTranslationLink,
} from "./remote-host-lookups";

type CreateLibraryRemoteHostResolversOptions = {
  pairedRemoteHosts: () => HostRecord[];
  fetchSignedJson: <T>(
    host: HostRecord,
    url: string,
    timeoutMs?: number,
    init?: RequestInit,
  ) => Promise<T>;
  markHostFetchFailed: (host: HostRecord) => void;
};

export function createLibraryRemoteHostResolvers({
  pairedRemoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
}: CreateLibraryRemoteHostResolversOptions) {
  function remoteLibraryLookupOptions() {
    return {
      pairedRemoteHosts,
      fetchLibrarySnapshot: (host: HostRecord) =>
        fetchSignedJson<LibrarySnapshotResponse>(host, `${host.address}/api/library?scope=local`),
      markHostFetchFailed,
    };
  }

  return {
    remoteHostForLibrarySkill(skillId: string, sourceVariantId?: string) {
      return findRemoteHostForLibrarySkill(skillId, sourceVariantId, remoteLibraryLookupOptions());
    },

    remoteHostForSkillTranslation(translationId: string) {
      return findRemoteHostForSkillTranslation(translationId, remoteLibraryLookupOptions());
    },

    remoteHostForSkillTranslationLink(linkId: string) {
      return findRemoteHostForSkillTranslationLink(linkId, remoteLibraryLookupOptions());
    },
  };
}
