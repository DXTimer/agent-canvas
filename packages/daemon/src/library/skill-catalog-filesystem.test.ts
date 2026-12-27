import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LibraryManagedSkill, ProjectDeploymentRecord } from "@agent-canvas/shared";
import { discoverLocalSkills } from "./local-discovery";
import { discoveredSkillVariant } from "./discovered-variant-sync";
import { buildLocalLibrarySnapshot } from "./local-snapshot";

test("disk discovery folds worktree copies, splits changed support files, and recovers on restore", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-skill-catalog-"));
  const projects = [join(root, "main"), join(root, "worktree-a"), join(root, "worktree-b")];
  const body =
    "---\nname: review\ndescription: Review changes carefully\nversion: 1.0.0\n---\nUse scripts/review.sh\n";
  const skillDirs = projects.map((project) => join(project, ".agents", "skills", "review"));
  const globalDir = join(root, "home", ".claude", "skills", "review");
  try {
    for (const dir of [...skillDirs, globalDir]) {
      mkdirSync(join(dir, "scripts"), { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), body);
      writeFileSync(join(dir, "scripts", "review.sh"), "echo review\n");
    }
    const options = {
      hostId: "local",
      dataDir: join(root, "data"),
      repoRoot: projects[0],
      homeDir: join(root, "home"),
      deployments: projects.map((path, index) => ({
        id: `deployment-${index}`,
        contextId: `worktree-${index}`,
        path,
      })) as ProjectDeploymentRecord[],
    };
    let managedSkills: LibraryManagedSkill[] = [];
    const read = () => {
      const discoveredSkills = discoverLocalSkills(options);
      return buildLocalLibrarySnapshot({
        localHost: {
          id: "local",
          name: "Studio Mac",
          address: "http://127.0.0.1",
          daemonVersion: "test",
          capabilities: [],
          lastSeen: "2026-10-16T00:00:00Z",
          status: "online",
        },
        discoveredSkills,
        currentVariants: discoveredSkills.map((location) =>
          discoveredSkillVariant("local", location, "2026-10-16T00:00:00Z"),
        ),
        translationLinks: [],
        translations: [],
        definitions: [],
        activations: [],
        currentMcpVariants: [],
        restartNeededMcpIds: new Set(),
        managedSkills,
        setups: [],
        presets: [],
      });
    };
    const initial = read();
    expect(initial.skills).toHaveLength(1);
    expect(initial.skills[0].variants).toHaveLength(4);
    expect(initial.skills[0].harnesses).toEqual(["claude", "codex"]);
    expect(new Set(initial.skills[0].variants.map((variant) => variant.path))).toEqual(
      new Set([...skillDirs, globalDir]),
    );
    managedSkills = [
      {
        id: "managed-review",
        skillId: "review",
        name: "review",
        desc: "Review changes carefully",
        revision: initial.skills[0].variants[0].hash,
        files: initial.skills[0].files,
        ownerHostId: "local",
        sourceVariantIds: [initial.skills[0].variants[0].id],
        createdAt: "2026-10-16T00:00:00Z",
        updatedAt: "2026-10-16T00:00:00Z",
      },
    ];
    expect(read().skills).toHaveLength(1);

    // SKILL.md and declared version still match; changed bundled behavior must stay separate.
    const script = join(skillDirs[1], "scripts", "review.sh");
    writeFileSync(script, "echo changed\n");
    const changed = read();
    expect(changed.skills).toHaveLength(2);
    expect(
      changed.skills.find((skill) => skill.catalogId === initial.skills[0].catalogId)?.variants,
    ).toHaveLength(3);
    expect(changed.skills.flatMap((skill) => skill.variants)).toHaveLength(4);
    expect(readFileSync(join(skillDirs[1], "SKILL.md"), "utf8")).toBe(body);

    writeFileSync(script, "echo review\n");
    expect(read().skills[0].catalogId).toBe(initial.skills[0].catalogId);
    expect(read().skills[0].variants).toHaveLength(4);
    rmSync(skillDirs[0], { recursive: true });
    expect(read().skills[0].catalogId).toBe(initial.skills[0].catalogId);
    expect(read().skills[0].variants).toHaveLength(3);

    for (const dir of [...skillDirs, globalDir]) rmSync(dir, { recursive: true, force: true });
    const stored = read();
    expect(stored.skills).toHaveLength(1);
    expect(stored.skills[0].catalogId).toBe(initial.skills[0].catalogId);
    expect(stored.skills[0].variants).toHaveLength(0);

    mkdirSync(join(skillDirs[0], "scripts"), { recursive: true });
    writeFileSync(join(skillDirs[0], "SKILL.md"), body);
    writeFileSync(join(skillDirs[0], "scripts", "review.sh"), "echo changed\n");
    expect(read().skills).toHaveLength(2);
    expect(
      read().skills.find((skill) => skill.catalogId === initial.skills[0].catalogId)?.variants,
    ).toHaveLength(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
