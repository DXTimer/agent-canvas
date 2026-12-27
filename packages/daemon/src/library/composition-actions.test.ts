import { describe, expect, test } from "bun:test";
import type {
  LibraryManagedSkill,
  LibraryPreset,
  LibrarySetup,
  LibrarySkill,
  LibrarySnapshotResponse,
} from "@agent-canvas/shared";
import { createLibraryCompositionActions, previewLibraryComposition } from "./composition-actions";

function managed(id: string, skillId = id): LibraryManagedSkill {
  return {
    id,
    skillId,
    name: skillId,
    desc: `${skillId} description`,
    revision: `${skillId}-revision`,
    files: ["SKILL.md"],
    ownerHostId: "host-a",
    sourceVariantIds: [`${skillId}-source`],
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  };
}

function placedSkill(asset: LibraryManagedSkill, hash = asset.revision): LibrarySkill {
  return {
    catalogId: `host-a:global:global:${asset.skillId}`,
    id: asset.skillId,
    name: asset.name,
    desc: asset.desc,
    source: "local",
    repo: null,
    scope: "global",
    version: hash,
    harnesses: ["codex"],
    translatable: ["claude"],
    update: null,
    plugin: null,
    versions: [{ ver: hash, pass: null }],
    files: ["SKILL.md"],
    presets: [],
    nodes: { "host-a": { state: "synced", ver: hash } },
    variants: [
      {
        id: `${asset.skillId}-placement`,
        skillId: asset.skillId,
        name: asset.name,
        harness: "codex",
        source: "local",
        scope: "global",
        hostId: "host-a",
        locator: `file:/tmp/${asset.skillId}`,
        path: `/tmp/${asset.skillId}`,
        version: hash,
        hash,
        files: ["SKILL.md"],
        createdAt: "2026-07-16T00:00:00.000Z",
        lastSeenAt: "2026-07-16T00:00:00.000Z",
      },
    ],
    translationLinks: [],
    translations: [],
  };
}

function snapshot({
  assets = [],
  skills = [],
  setups = [],
  presets = [],
}: {
  assets?: LibraryManagedSkill[];
  skills?: LibrarySkill[];
  setups?: LibrarySetup[];
  presets?: LibraryPreset[];
} = {}): LibrarySnapshotResponse {
  return {
    machines: [{ id: "host-a", status: "live" }],
    managedSkills: assets,
    skills,
    mcps: [],
    setups,
    presets,
    plugins: [],
  };
}

const target = { hostId: "host-a", harness: "codex", scope: "global" } as const;

describe("library composition preview", () => {
  test("removes only items owned by the previous setup", () => {
    const keep = managed("managed-keep", "keep");
    const remove = managed("managed-remove", "remove");
    const unrelated = managed("managed-unrelated", "unrelated");
    const current: LibrarySetup = {
      id: "setup-a",
      name: "Codex global",
      target,
      items: [
        { kind: "skill", assetId: keep.id },
        { kind: "skill", assetId: remove.id },
      ],
      appliedItems: [
        { kind: "skill", assetId: keep.id, revision: keep.revision, name: keep.name },
        { kind: "skill", assetId: remove.id, revision: remove.revision, name: remove.name },
      ],
      status: "applied",
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt: "2026-07-16T00:00:00.000Z",
    };

    const preview = previewLibraryComposition(
      snapshot({
        assets: [keep, remove, unrelated],
        skills: [placedSkill(keep), placedSkill(remove), placedSkill(unrelated)],
        setups: [current],
      }),
      { target, items: [{ kind: "skill", assetId: keep.id }] },
    );

    expect(preview.changes.map((change) => [change.name, change.action])).toEqual([
      ["keep", "keep"],
      ["remove", "remove"],
    ]);
    expect(preview.changes.some((change) => change.name === "unrelated")).toBe(false);
    expect(preview.canApply).toBe(true);
  });

  test("surfaces missing assets and conflicting target revisions", () => {
    const asset = managed("managed-review", "review");
    const preview = previewLibraryComposition(
      snapshot({ assets: [asset], skills: [placedSkill(asset, "different-revision")] }),
      {
        target,
        items: [
          { kind: "skill", assetId: asset.id },
          { kind: "skill", assetId: "missing-skill" },
        ],
      },
    );

    expect(preview.changes.map((change) => change.action)).toEqual(["conflict", "missing"]);
    expect(preview.canApply).toBe(false);
  });
});

describe("library composition actions", () => {
  test("persists reference-only presets and rejects placement ids", async () => {
    const asset = managed("managed-review", "review");
    let preset: LibraryPreset | undefined;
    const actions = createLibraryCompositionActions({
      hostId: "host-a",
      now: () => "2026-07-16T00:00:00.000Z",
      registry: {
        listSetups: () => [],
        getPreset: () => preset,
        persistSetup: () => undefined,
        persistPreset: (value) => {
          preset = value;
        },
        deletePreset: () => {
          preset = undefined;
        },
      },
      fleetLibrary: async () => snapshot({ assets: [asset], presets: preset ? [preset] : [] }),
    });

    const response = await actions.createPreset({
      name: "Review setup",
      items: [{ kind: "skill", assetId: asset.id }],
    });
    expect(response.preset?.items).toEqual([{ kind: "skill", assetId: asset.id }]);
    expect(response.preset).not.toHaveProperty("skills");

    await expect(
      actions.createPreset({
        name: "Broken",
        items: [{ kind: "skill", assetId: "review-placement" }],
      }),
    ).rejects.toThrow("missing Library assets");
  });
});
