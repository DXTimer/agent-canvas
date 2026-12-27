import type { HostRecord, LibrarySnapshotResponse } from "@agent-canvas/shared";
import { findOnFleet } from "../hosts/fleet-fan-out";

type RemoteLibraryLookupOptions = {
  pairedRemoteHosts: () => HostRecord[];
  fetchLibrarySnapshot: (host: HostRecord) => Promise<LibrarySnapshotResponse>;
  markHostFetchFailed: (host: HostRecord) => void;
};

export async function remoteHostForLibrarySkill(
  skillId: string,
  sourceVariantId: string | undefined,
  options: RemoteLibraryLookupOptions,
) {
  return findOnFleet({
    remoteHosts: options.pairedRemoteHosts(),
    probe: async (host) => {
      const library = await options.fetchLibrarySnapshot(host);
      const skill = library.skills.find(
        (candidate) =>
          candidate.id === skillId &&
          (!sourceVariantId ||
            candidate.variants.some((variant) => variant.id === sourceVariantId)),
      );
      return skill ? host : null;
    },
    onHostFailure: options.markHostFetchFailed,
  });
}

export async function remoteHostForSkillTranslation(
  translationId: string,
  options: RemoteLibraryLookupOptions,
) {
  return findOnFleet({
    remoteHosts: options.pairedRemoteHosts(),
    probe: async (host) => {
      const library = await options.fetchLibrarySnapshot(host);
      const found = library.skills.some((skill) =>
        skill.translations?.some((translation) => translation.id === translationId),
      );
      return found ? host : null;
    },
    onHostFailure: options.markHostFetchFailed,
  });
}

export async function remoteHostForSkillTranslationLink(
  linkId: string,
  options: RemoteLibraryLookupOptions,
) {
  return findOnFleet({
    remoteHosts: options.pairedRemoteHosts(),
    probe: async (host) => {
      const library = await options.fetchLibrarySnapshot(host);
      const found = library.skills.some((skill) =>
        skill.translationLinks?.some((link) => link.id === linkId),
      );
      return found ? host : null;
    },
    onHostFailure: options.markHostFetchFailed,
  });
}
