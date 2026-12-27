import { describe, expect, test } from "bun:test";
import type { LibraryManagedSkill, LibraryMcp, LibraryPreset } from "@agent-canvas/shared";
import type { Skill } from "../data/library";
import { compatiblePresetHostIds, managedSkillForCatalog } from "./library-asset-hosts";

function managed(id: string, hostId: string): LibraryManagedSkill {
  return {
    id,
    skillId: "review",
    name: "review",
    desc: "Review",
    revision: id,
    files: ["SKILL.md"],
    ownerHostId: hostId,
    sourceVariantIds: [],
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  };
}

test("managed skill selection follows the selected catalog host", () => {
  const skill = {
    id: "review",
    variants: [{ hostId: "host-b" }],
    nodes: { "host-b": { state: "synced" } },
  } as unknown as Skill;

  expect(
    managedSkillForCatalog(skill, [managed("asset-a", "host-a"), managed("asset-b", "host-b")]),
  ).toMatchObject({ id: "asset-b", ownerHostId: "host-b" });
});

test("a grouped skill prefers the Library copy matching its content revision", () => {
  const skill = {
    id: "review",
    variants: [
      { hostId: "host-a", hash: "asset-b" },
      { hostId: "host-b", hash: "asset-b" },
    ],
    nodes: { "host-a": { state: "synced" }, "host-b": { state: "synced" } },
  } as unknown as Skill;
  expect(
    managedSkillForCatalog(skill, [managed("asset-a", "host-a"), managed("asset-b", "host-b")])?.id,
  ).toBe("asset-b");
});

describe("preset host compatibility", () => {
  const preset = {
    id: "preset-a",
    ownerHostId: "storage-host",
    name: "Review tools",
    color: "#4493f8",
    desc: "",
    items: [
      { kind: "skill", assetId: "asset-b" },
      { kind: "mcp", assetId: "mcp-a" },
    ],
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  } satisfies LibraryPreset;

  test("uses the common asset host rather than the preset storage owner", () => {
    const mcp = { id: "mcp-a", definitionHostIds: ["host-a", "host-b"] } as LibraryMcp;
    expect(compatiblePresetHostIds(preset, [managed("asset-b", "host-b")], [mcp])).toEqual([
      "host-b",
    ]);
  });

  test("rejects a preset whose assets do not coexist on one host", () => {
    const mcp = { id: "mcp-a", definitionHostIds: ["host-a"] } as LibraryMcp;
    expect(compatiblePresetHostIds(preset, [managed("asset-b", "host-b")], [mcp])).toEqual([]);
  });
});
