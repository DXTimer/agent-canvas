import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LibraryManagedSkill, LibrarySnapshotResponse } from "@agent-canvas/shared";
import { directorySha, listRelativeFiles } from "./skill-files";
import type { SkillLocation } from "./local-discovery";
import { createManagedSkillActions } from "./managed-skill-actions";

const cleanup: string[] = [];

afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const root = join(tmpdir(), `agent-canvas-managed-skill-${crypto.randomUUID()}`);
  const sourceDir = join(root, "source", "review-v2");
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, "SKILL.md"), "---\nname: Review\n---\nReview carefully.\n");
  writeFileSync(join(sourceDir, "notes.txt"), "first revision\n");
  cleanup.push(root);

  const location = (): SkillLocation => ({
    id: "variant-review",
    skillId: "review",
    harness: "codex",
    source: "local",
    scope: "project",
    root: join(root, "source"),
    projectPath: root,
    dir: sourceDir,
    locator: `file:${sourceDir}`,
    name: "Review",
    desc: "Review carefully.",
    version: directorySha(sourceDir),
    files: listRelativeFiles(sourceDir).sort(),
    sha: directorySha(sourceDir),
  });
  let managed: LibraryManagedSkill | undefined;
  const emptySnapshot = (): LibrarySnapshotResponse => ({
    machines: [],
    managedSkills: managed ? [managed] : [],
    skills: [],
    mcps: [],
    setups: [],
    presets: [],
    plugins: [],
  });
  const actions = createManagedSkillActions({
    hostId: "host-a",
    dataDir: join(root, "data"),
    now: () => "2026-07-16T00:00:00.000Z",
    registry: {
      get: () => managed,
      persist: (skill) => {
        managed = skill;
      },
    },
    discoverLocalSkills: () => [location()],
    removeSkillLocation: (source) => {
      rmSync(source.dir, { recursive: true, force: true });
      return true;
    },
    fleetLibrary: async () => emptySnapshot(),
  });
  return { root, sourceDir, actions, getManaged: () => managed };
}

describe("managed skill import", () => {
  test("copies one exact discovered revision into harness-neutral managed storage", async () => {
    const { root, actions, getManaged } = fixture();

    const response = await actions.importSkill("review", { sourceVariantId: "variant-review" });
    const managed = getManaged();

    expect(response.managedSkill).toEqual(managed);
    expect(managed?.sourceVariantIds).toEqual(["variant-review"]);
    expect(
      readFileSync(
        join(root, "data", "library", "managed-skills", managed!.id, "notes.txt"),
        "utf8",
      ),
    ).toBe("first revision\n");
  });

  test("can take a placement under management and remove only after byte verification", async () => {
    const { root, sourceDir, actions, getManaged } = fixture();
    await actions.importSkill("review", {
      sourceVariantId: "variant-review",
      removeSource: true,
    });
    expect(existsSync(sourceDir)).toBe(false);
    expect(
      readFileSync(
        join(root, "data", "library", "managed-skills", getManaged()!.id, "SKILL.md"),
        "utf8",
      ),
    ).toContain("Review carefully");
  });

  test("removes the exact discovered directory when frontmatter names another sibling", async () => {
    const { root, sourceDir, actions } = fixture();
    const frontmatterNamedSibling = join(root, "source", "review");
    mkdirSync(frontmatterNamedSibling, { recursive: true });
    writeFileSync(join(frontmatterNamedSibling, "KEEP.txt"), "unrelated placement\n");

    await actions.importSkill("review", {
      sourceVariantId: "variant-review",
      removeSource: true,
    });

    expect(existsSync(sourceDir)).toBe(false);
    expect(readFileSync(join(frontmatterNamedSibling, "KEEP.txt"), "utf8")).toBe(
      "unrelated placement\n",
    );
  });

  test("is idempotent for the same revision and rejects silent replacement", async () => {
    const { root, sourceDir, actions, getManaged } = fixture();
    await actions.importSkill("review", { sourceVariantId: "variant-review" });
    const managed = getManaged()!;
    await actions.importSkill("review", { sourceVariantId: "variant-review" });

    writeFileSync(join(sourceDir, "notes.txt"), "second revision\n");
    writeFileSync(join(sourceDir, "new.txt"), "new file\n");

    await expect(
      actions.importSkill("review", { sourceVariantId: "variant-review" }),
    ).rejects.toThrow("Confirm replacement first");
    expect(
      readFileSync(
        join(root, "data", "library", "managed-skills", managed.id, "notes.txt"),
        "utf8",
      ),
    ).toBe("first revision\n");
  });

  test("confirmed replacement is atomic and removes files absent from the new revision", async () => {
    const { root, sourceDir, actions, getManaged } = fixture();
    await actions.importSkill("review", { sourceVariantId: "variant-review" });
    const assetId = getManaged()!.id;

    rmSync(join(sourceDir, "notes.txt"));
    writeFileSync(join(sourceDir, "new.txt"), "replacement\n");
    await actions.importSkill("review", { sourceVariantId: "variant-review", replace: true });

    const target = join(root, "data", "library", "managed-skills", assetId);
    expect(existsSync(join(target, "notes.txt"))).toBe(false);
    expect(readFileSync(join(target, "new.txt"), "utf8")).toBe("replacement\n");
  });
});
