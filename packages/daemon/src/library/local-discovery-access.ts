import type { AgentHarness } from "@agent-canvas/shared";
import {
  discoverLocalMcps as discoverLocalMcpsFromDisk,
  discoverLocalSkills as discoverLocalSkillsFromDisk,
  removeSkillLocation as removeSkillLocationFromDisk,
  skillRootForHarness as skillRootForHarnessFromLocalDiscovery,
  removeSkillPayload as removeSkillPayloadFromDisk,
  writeSkillPayload as writeSkillPayloadToDisk,
  type LocalLibraryDiscoveryOptions,
  type SkillPayload,
} from "./local-discovery";

export function createLocalLibraryDiscoveryAccess(options: () => LocalLibraryDiscoveryOptions) {
  return {
    skillRootForHarness(harness: AgentHarness, scope: "global" | "project", projectPath?: string) {
      return skillRootForHarnessFromLocalDiscovery(options(), harness, scope, projectPath);
    },

    discoverSkills() {
      return discoverLocalSkillsFromDisk(options());
    },

    writeSkillPayload(
      payload: SkillPayload,
      harness: AgentHarness,
      scope: "global" | "project",
      projectPath?: string,
      replace = false,
    ) {
      return writeSkillPayloadToDisk(options(), payload, harness, scope, projectPath, replace);
    },

    removeSkillPayload(
      name: string,
      harness: AgentHarness,
      scope: "global" | "project",
      projectPath?: string,
    ) {
      return removeSkillPayloadFromDisk(options(), name, harness, scope, projectPath);
    },

    removeSkillLocation(location: ReturnType<typeof discoverLocalSkillsFromDisk>[number]) {
      return removeSkillLocationFromDisk(location);
    },

    discoverMcps() {
      return discoverLocalMcpsFromDisk(options());
    },
  };
}
