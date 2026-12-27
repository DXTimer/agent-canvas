import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  AgentHarness,
  LibrarySkillVariantSource,
  ProjectDeploymentRecord,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { stableId } from "../system/ids";
import {
  directorySha,
  listRelativeFiles,
  parseSkillFrontmatter,
  safeSkillName,
  slugId,
} from "./skill-files";

export { discoverLocalMcps } from "./local-mcp-discovery";

export type SkillLocation = {
  id: string;
  skillId: string;
  harness: AgentHarness;
  source: LibrarySkillVariantSource;
  scope: "global" | "project";
  root: string;
  projectPath?: string;
  contextId?: string;
  dir: string;
  locator: string;
  name: string;
  desc: string;
  version: string;
  files: string[];
  sha: string;
};

export type SkillPayload = {
  name: string;
  desc: string;
  files: Array<{ path: string; content: string }>;
};

export type LocalLibraryDiscoveryOptions = {
  hostId: string;
  dataDir: string;
  repoRoot: string;
  deployments: ProjectDeploymentRecord[];
  /**
   * Home directory for global skill scopes and native MCP configuration.
   * Defaults to the real home directory. Tests MUST set this to a temp dir:
   * without it, discovery walks the developer's own installed skills and any
   * assertion about which skills exist depends on that machine.
   */
  homeDir?: string;
};

function discoveryHome(options: LocalLibraryDiscoveryOptions) {
  return options.homeDir ?? homedir();
}

function managedSkillRoot(options: LocalLibraryDiscoveryOptions, harness: AgentHarness) {
  return join(options.dataDir, "library", "skills", harness);
}

export function skillRootForHarness(
  options: LocalLibraryDiscoveryOptions,
  harness: AgentHarness,
  scope: "global" | "project",
  projectPath?: string,
) {
  if (harness === "claude") {
    return scope === "global"
      ? join(discoveryHome(options), ".claude", "skills")
      : join(projectPath ?? options.repoRoot, ".claude", "skills");
  }
  if (harness === "codex") {
    return scope === "global"
      ? join(discoveryHome(options), ".agents", "skills")
      : join(projectPath ?? options.repoRoot, ".agents", "skills");
  }
  return managedSkillRoot(options, harness);
}

function skillRoots(options: LocalLibraryDiscoveryOptions) {
  const projectRoots = options.deployments.flatMap((deployment) => [
    {
      harness: "claude" as const,
      source: "local" as const,
      scope: "project" as const,
      root: join(deployment.path, ".claude", "skills"),
      projectPath: deployment.path,
      contextId: deployment.contextId,
    },
    {
      harness: "codex" as const,
      source: "local" as const,
      scope: "project" as const,
      root: join(deployment.path, ".agents", "skills"),
      projectPath: deployment.path,
      contextId: deployment.contextId,
    },
  ]);
  const fallbackProjectRoots = [
    {
      harness: "claude" as const,
      source: "local" as const,
      scope: "project" as const,
      root: join(options.repoRoot, ".claude", "skills"),
      projectPath: options.repoRoot,
    },
    {
      harness: "codex" as const,
      source: "local" as const,
      scope: "project" as const,
      root: join(options.repoRoot, ".agents", "skills"),
      projectPath: options.repoRoot,
    },
  ].filter((root) => existsSync(root.root));
  return [
    ...projectRoots,
    ...fallbackProjectRoots,
    {
      harness: "claude" as const,
      source: "local" as const,
      scope: "global" as const,
      root: join(discoveryHome(options), ".claude", "skills"),
    },
    {
      harness: "codex" as const,
      source: "local" as const,
      scope: "global" as const,
      root: join(discoveryHome(options), ".agents", "skills"),
    },
    {
      harness: "codex" as const,
      source: "local" as const,
      scope: "global" as const,
      root: join(discoveryHome(options), ".codex", "skills"),
    },
    {
      harness: "claude" as const,
      source: "managed" as const,
      scope: "global" as const,
      root: managedSkillRoot(options, "claude"),
    },
    {
      harness: "codex" as const,
      source: "managed" as const,
      scope: "global" as const,
      root: managedSkillRoot(options, "codex"),
    },
  ].filter(
    (root, index, roots) => roots.findIndex((candidate) => candidate.root === root.root) === index,
  );
}

export function discoverLocalSkills(options: LocalLibraryDiscoveryOptions): SkillLocation[] {
  const found: SkillLocation[] = [];
  for (const root of skillRoots(options)) {
    if (!existsSync(root.root)) continue;
    for (const entry of readdirSync(root.root, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const dir = join(root.root, entry.name);
      const skillMd = join(dir, "SKILL.md");
      if (!existsSync(skillMd)) continue;
      const content = readFileSync(skillMd, "utf8");
      const frontmatter = parseSkillFrontmatter(content);
      const name = frontmatter.name || entry.name;
      const skillId = slugId(name);
      const files = listRelativeFiles(dir).sort();
      const sha = directorySha(dir);
      const locator = `file:${dir}`;
      const id = stableId(
        `skill-variant:${options.hostId}:${root.harness}:${root.scope}:${locator}`,
      );
      found.push({
        id,
        skillId,
        harness: root.harness,
        source: root.source,
        scope: root.scope,
        root: root.root,
        projectPath: "projectPath" in root ? root.projectPath : undefined,
        contextId:
          "contextId" in root && typeof root.contextId === "string" ? root.contextId : undefined,
        dir,
        locator,
        name,
        desc: frontmatter.description || "Local skill discovered on disk.",
        version: frontmatter.version || sha,
        files,
        sha,
      });
    }
  }
  return found;
}

export function skillPayloadFromLocation(location: SkillLocation): SkillPayload {
  return {
    name: location.name,
    desc: location.desc,
    files: location.files.map((file) => ({
      path: file,
      content: readFileSync(join(location.dir, file)).toString("base64"),
    })),
  };
}

export function writeSkillPayload(
  options: LocalLibraryDiscoveryOptions,
  payload: SkillPayload,
  harness: AgentHarness,
  scope: "global" | "project",
  projectPath?: string,
  replace = false,
) {
  if (harness !== "claude" && harness !== "codex") {
    throw httpError(400, `Unsupported skill harness: ${harness}`);
  }
  const name = safeSkillName(payload.name);
  const root = skillRootForHarness(options, harness, scope, projectPath);
  const target = join(root, name);
  if (replace && existsSync(target)) rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  for (const file of payload.files) {
    const normalized = file.path
      .split(/[\\/]+/)
      .filter(Boolean)
      .join("/");
    if (!normalized || normalized.startsWith("..")) continue;
    const outPath = join(target, normalized);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, Buffer.from(file.content, "base64"));
  }
}

export function removeSkillPayload(
  options: LocalLibraryDiscoveryOptions,
  name: string,
  harness: AgentHarness,
  scope: "global" | "project",
  projectPath?: string,
) {
  if (harness !== "claude" && harness !== "codex") {
    throw httpError(400, `Unsupported skill harness: ${harness}`);
  }
  const target = join(
    skillRootForHarness(options, harness, scope, projectPath),
    safeSkillName(name),
  );
  if (!existsSync(target)) return false;
  rmSync(target, { recursive: true, force: true });
  return true;
}

/** Remove the exact placement returned by discovery, independent of frontmatter naming. */
export function removeSkillLocation(location: SkillLocation) {
  const root = resolve(location.root);
  const target = resolve(location.dir);
  if (dirname(target) !== root) {
    throw httpError(400, `Skill placement is outside its discovered root: ${location.dir}`);
  }
  if (!existsSync(target)) return false;
  rmSync(target, { recursive: true, force: true });
  return true;
}
