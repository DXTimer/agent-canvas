import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  LibraryManagedSkill,
  LibraryMcp,
  LibraryMcpActivation,
  LibrarySetup,
  LibrarySkill,
  LibrarySnapshotResponse,
} from "@agent-canvas/shared";
import { directorySha } from "./skill-files";
import {
  discoverLocalSkills,
  removeSkillPayload,
  writeSkillPayload,
  type LocalLibraryDiscoveryOptions,
  type SkillPayload,
} from "./local-discovery";
import { writeManagedSkillPayload } from "./managed-skill-files";
import { discoverCodexMcpFile, mcpSha } from "./mcp-config";
import { writeMcpPayload } from "./mcp-installation";
import type { McpDefinitionWithRawConfigs } from "./records";
import { createLibrarySetupApplyActions } from "./setup-apply-actions";
import { skillVariantFromLocation } from "./variant-mappers";

const cleanup: string[] = [];

afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function skillPayload(name: string): SkillPayload {
  return {
    name,
    desc: `${name} skill`,
    files: [
      {
        path: "SKILL.md",
        content: Buffer.from(
          `---\nname: ${name}\ndescription: ${name} skill\n---\nUse ${name}.\n`,
        ).toString("base64"),
      },
    ],
  };
}

function fixture() {
  const root = join(tmpdir(), `agent-canvas-setup-apply-${crypto.randomUUID()}`);
  const projectPath = join(root, "project");
  const dataDir = join(root, "data");
  // Global-scope skill discovery must not reach the developer's real
  // ~/.claude/skills — otherwise this suite's "which skills exist" assertions
  // depend on whatever the machine happens to have installed.
  const homeDir = join(root, "home");
  mkdirSync(projectPath, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  cleanup.push(root);
  const discovery: LocalLibraryDiscoveryOptions = {
    hostId: "host-a",
    dataDir,
    repoRoot: projectPath,
    deployments: [],
    homeDir,
  };
  const payload = skillPayload("review");
  writeManagedSkillPayload({ dataDir, assetId: "managed-review", payload, replace: false });
  const managedDir = join(dataDir, "library", "managed-skills", "managed-review");
  const asset: LibraryManagedSkill = {
    id: "managed-review",
    skillId: "review",
    name: "review",
    desc: "review skill",
    revision: directorySha(managedDir),
    files: ["SKILL.md"],
    ownerHostId: "host-a",
    sourceVariantIds: ["source-review"],
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  };
  const mcpConfig = { command: "review-mcp", args: ["--safe"], enabled: true };
  const definition: McpDefinitionWithRawConfigs = {
    id: "review-mcp",
    name: "review-mcp",
    desc: "Review MCP",
    transport: "stdio",
    source: "local",
    repo: null,
    version: mcpSha(mcpConfig),
    command: "review-mcp",
    args: ["--safe"],
    env: [],
    headers: [],
    discoveredFrom: [],
    rawConfigs: {},
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  };
  let setup: LibrarySetup = {
    id: "setup-a",
    name: "Review setup",
    target: { hostId: "host-a", harness: "codex", scope: "project", projectPath },
    items: [
      { kind: "skill", assetId: asset.id },
      { kind: "mcp", assetId: definition.id },
    ],
    appliedItems: [],
    status: "draft",
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  };
  let activations: LibraryMcpActivation[] = [];
  let clock = 0;

  const discoverSkills = () => discoverLocalSkills(discovery);
  const discoverMcps = () =>
    discoverCodexMcpFile(join(projectPath, ".codex", "config.toml"), "project", projectPath);
  const snapshot = (): LibrarySnapshotResponse => {
    const locations = discoverSkills().filter((location) => location.source !== "managed");
    const skills: LibrarySkill[] = locations.map((location) => ({
      catalogId: `host-a:${location.scope}:${projectPath}:${location.skillId}`,
      id: location.skillId,
      name: location.name,
      desc: location.desc,
      source: "local",
      repo: null,
      scope: location.scope,
      version: location.version,
      harnesses: [location.harness],
      translatable: [],
      update: null,
      plugin: null,
      versions: [{ ver: location.version, pass: null }],
      files: location.files,
      presets: [],
      nodes: { "host-a": { state: "synced", ver: location.version } },
      variants: [skillVariantFromLocation("host-a", location, "2026-07-16T00:00:00.000Z")],
      translationLinks: [],
      translations: [],
    }));
    const active = activations.filter((activation) => activation.status !== "yanked");
    const mcp: LibraryMcp = {
      id: definition.id,
      name: definition.name,
      desc: definition.desc,
      transport: definition.transport,
      source: "local",
      repo: null,
      scope: "project",
      version: definition.version,
      harnesses: active.map((activation) => activation.harness),
      tools: 0,
      env: [],
      update: null,
      plugin: null,
      runningIn: 0,
      needsRestart: false,
      nodes: { "host-a": { state: active.length ? "synced" : "missing" } },
      status: active.length ? "active" : "registry_only",
      definition,
      activations,
      variants: [],
    };
    return {
      machines: [{ id: "host-a", status: "live" }],
      managedSkills: [asset],
      skills,
      mcps: [mcp],
      setups: [setup],
      presets: [],
      plugins: [],
    };
  };
  const actions = createLibrarySetupApplyActions({
    hostId: "host-a",
    dataDir,
    now: () => `2026-07-16T00:00:0${++clock}.000Z`,
    registry: {
      getSetup: (id) => (id === setup.id ? setup : undefined),
      persistSetup: (value) => {
        setup = value;
      },
    },
    mcpRegistry: {
      getDefinition: (id) => (id === definition.id ? definition : undefined),
      listActivations: (definitionId) =>
        definitionId
          ? activations.filter((activation) => activation.definitionId === definitionId)
          : activations,
      persistActivation: (activation) => {
        activations = [
          ...activations.filter((candidate) => candidate.id !== activation.id),
          activation,
        ];
      },
      deleteActivation: (id) => {
        activations = activations.filter((activation) => activation.id !== id);
      },
    },
    restartNeededMcpIds: new Set(),
    listManagedSkills: () => [asset],
    discoverLocalSkills: discoverSkills,
    discoverLocalMcps: discoverMcps,
    writeSkillPayload: (next, harness, scope, targetProjectPath, replace) =>
      writeSkillPayload(discovery, next, harness, scope, targetProjectPath, replace),
    removeSkillPayload: (name, harness, scope, targetProjectPath) =>
      removeSkillPayload(discovery, name, harness, scope, targetProjectPath),
    fleetLibrary: async () => snapshot(),
  });
  return {
    root,
    projectPath,
    asset,
    definition,
    actions,
    getSetup: () => setup,
    setSetup: (value: LibrarySetup) => {
      setup = value;
    },
    discoverSkills,
    discoverMcps,
  };
}

describe("library setup apply", () => {
  test("applies and later removes only setup-owned skill and MCP placements", async () => {
    const f = fixture();
    writeMcpPayload(
      { name: "unrelated", config: { command: "leave-me" } },
      "codex",
      "project",
      f.projectPath,
    );

    const applied = await f.actions.applySetup("setup-a", {
      expectedUpdatedAt: f.getSetup().updatedAt,
    });

    expect(applied.setup?.status).toBe("applied");
    expect(applied.setup?.appliedItems).toHaveLength(2);
    expect(existsSync(join(f.projectPath, ".agents", "skills", "review", "SKILL.md"))).toBe(true);
    expect(
      f
        .discoverMcps()
        .map((location) => location.name)
        .sort(),
    ).toEqual(["review-mcp", "unrelated"]);

    f.setSetup({
      ...f.getSetup(),
      items: [],
      status: "draft",
      updatedAt: "2026-07-16T00:00:09.000Z",
    });
    await f.actions.applySetup("setup-a", { expectedUpdatedAt: f.getSetup().updatedAt });

    expect(existsSync(join(f.projectPath, ".agents", "skills", "review"))).toBe(false);
    expect(f.discoverMcps().map((location) => location.name)).toEqual(["unrelated"]);
    expect(f.getSetup().appliedItems).toEqual([]);
    expect(f.getSetup().status).toBe("applied");
  });

  test("rejects stale apply requests before touching target files", async () => {
    const f = fixture();

    await expect(
      f.actions.applySetup("setup-a", { expectedUpdatedAt: "older-draft" }),
    ).rejects.toThrow("changed after it was reviewed");

    expect(f.discoverSkills().some((location) => location.name === "review")).toBe(false);
    expect(
      readFileSync(
        join(f.root, "data", "library", "managed-skills", f.asset.id, "SKILL.md"),
        "utf8",
      ),
    ).toContain("Use review");
  });

  test("rolls back an earlier skill write when a later MCP write fails", async () => {
    const f = fixture();
    writeFileSync(join(f.projectPath, ".codex"), "blocks config directory");

    await expect(f.actions.applySetup("setup-a")).rejects.toThrow();

    expect(existsSync(join(f.projectPath, ".agents", "skills", "review"))).toBe(false);
    expect(f.getSetup().status).toBe("draft");
    expect(f.getSetup().appliedItems).toEqual([]);
  });
});
