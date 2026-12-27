import { describe, expect, test } from "bun:test";
import type { SkillLocation } from "./local-discovery";
import { createLibraryPayloadSyncActions } from "./payload-sync-actions";

function actions(
  writeSkillPayload: (...args: unknown[]) => void,
  discoverLocalSkills: () => SkillLocation[] = () => [],
) {
  return createLibraryPayloadSyncActions({
    currentHostId: "host-a",
    restartNeededMcpIds: new Set(),
    listHosts: () => [],
    fleetLibrary: async () => ({
      machines: [],
      managedSkills: [],
      skills: [],
      mcps: [],
      setups: [],
      presets: [],
      plugins: [],
    }),
    fetchSignedJson: async () => {
      throw new Error("unexpected remote request");
    },
    sourceSkillPayload: () => ({
      name: "review",
      desc: "Review changes",
      files: [{ path: "SKILL.md", content: Buffer.from("# Review").toString("base64") }],
    }),
    sourceMcpPayload: () => {
      throw new Error("unused");
    },
    discoverLocalSkills,
    discoverLocalMcps: () => [],
    writeSkillPayload,
    writeMcpPayload: () => undefined,
  });
}

describe("library skill placement", () => {
  test("requires an explicit harness and scope", async () => {
    const library = actions(() => undefined);
    await expect(library.syncSkill("review", {})).rejects.toThrow(
      "Choose a target harness and scope",
    );
  });

  test("writes exactly one selected placement", async () => {
    const calls: unknown[][] = [];
    const library = actions((...args) => calls.push(args));

    await library.syncSkill("review", {
      sourceVariantId: "source-variant",
      hostId: "host-a",
      harness: "codex",
      scope: "project",
      projectPath: "/work/project",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].slice(1)).toEqual(["codex", "project", "/work/project", undefined]);
  });

  test("requires explicit replacement when the destination already exists", async () => {
    const calls: unknown[][] = [];
    const existing = {
      id: "target-variant",
      skillId: "review",
      harness: "codex" as const,
      source: "local" as const,
      scope: "global" as const,
      root: "/tmp/.agents/skills",
      dir: "/tmp/.agents/skills/review",
      locator: "file:/tmp/.agents/skills/review",
      name: "review",
      desc: "Review changes",
      version: "old",
      files: ["SKILL.md"],
      sha: "old",
    };
    const library = actions(
      (...args) => calls.push(args),
      () => [existing],
    );

    await expect(
      library.syncSkill("review", {
        sourceVariantId: "source-variant",
        harness: "codex",
        scope: "global",
      }),
    ).rejects.toThrow("already exists");

    await library.syncSkill("review", {
      sourceVariantId: "source-variant",
      harness: "codex",
      scope: "global",
      overwrite: true,
    });
    expect(calls[0].slice(1)).toEqual(["codex", "global", undefined, true]);
  });
});
