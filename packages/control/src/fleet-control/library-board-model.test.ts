import { describe, expect, test } from "bun:test";
import { seedSkills } from "../data/library-skill-seeds";
import { createInitialFleetState } from "./initial-state";
import { buildLibraryBoardModel } from "./library-board-model";
import type { Skill } from "../data/library";
import type { State } from "./types";

function board(skill: Skill, state: Partial<State> = {}) {
  return buildLibraryBoardModel({
    state: { ...createInitialFleetState("library"), ...state },
    skills: [skill],
    managedSkills: [],
    mcps: [],
    plugins: [],
    nodeCount: 2,
    cover: (nodes) => ({
      inst: Object.values(nodes).filter((node) => node.state !== "missing").length,
      drift: Object.values(nodes).filter((node) => node.state === "drift").length,
    }),
    dotsFor: () => [],
    staleHarnessesFor: () => new Set(),
    chip: () => ({}),
    setLibSource: () => undefined,
    setState: () => undefined,
    openLibDetail: () => undefined,
    hostName: (hostId) => (hostId === "host-a" ? "Studio Mac" : hostId),
  });
}

describe("library skills board", () => {
  test("describes discovered availability without treating other hosts as missing", () => {
    const skill = seedSkills()[0];
    skill.catalogId = "host-a:global:code-review";
    skill.nodes = { "host-a": { state: "synced", ver: skill.version } };
    skill.variants = [
      {
        ...skill.variants[0],
        id: "source-variant",
        hostId: "host-a",
        harness: "claude",
        path: "/tmp/host-a/.claude/skills/code-review",
      },
    ];
    skill.harnesses = ["claude"];

    const model = board(skill);

    expect(model.skillCards).toHaveLength(1);
    // Hosts by name, scope in words.
    expect(model.skillCards[0].availabilityText).toBe("Claude · Everywhere · Studio Mac");
    expect(model.skillCards[0].note).toBe("available");
    expect(model.skillCards[0].note).not.toContain("distribute");
  });

  test("reports multiple projects and mixed scope without duplicating agent installations", () => {
    const skill = seedSkills()[0];
    const base = skill.variants[0];
    skill.variants = [
      {
        ...base,
        id: "a-claude",
        hostId: "host-a",
        scope: "project",
        contextId: "project-a",
        path: "/work/a/.claude/skills/review",
      },
      {
        ...base,
        id: "a-codex",
        hostId: "host-a",
        scope: "project",
        contextId: "project-a",
        path: "/work/a/.agents/skills/review",
        harness: "codex",
      },
      {
        ...base,
        id: "b",
        hostId: "host-a",
        scope: "project",
        contextId: "project-b",
        path: "/work/b/.claude/skills/review",
      },
    ];
    skill.harnesses = ["claude", "codex"];
    expect(board(skill).skillCards[0].availabilityText).toBe(
      "Claude + Codex · 2 projects · Studio Mac · 3 locations",
    );
    skill.variants.push({ ...base, id: "global", hostId: "host-a", scope: "global" });
    expect(board(skill).skillCards[0].availabilityText).toBe(
      "Claude + Codex · Everywhere + 2 projects · Studio Mac · 4 locations",
    );
  });

  test("agent, host and scope filters must match the same installation", () => {
    const skill = seedSkills()[0];
    const base = skill.variants[0];
    skill.variants = [
      { ...base, id: "a", hostId: "host-a", harness: "claude", scope: "project" },
      { ...base, id: "b", hostId: "host-b", harness: "codex", scope: "global" },
    ];
    expect(board(skill, { libHarness: "codex", libHost: "host-a" }).skillCards).toHaveLength(0);
    expect(board(skill, { libHarness: "codex", libScope: "project" }).skillCards).toHaveLength(0);
    expect(
      board(skill, { libHarness: "codex", libHost: "host-b", libScope: "global" }).skillCards,
    ).toHaveLength(1);
  });
});
