import { readFile, readdir, access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { parse as parseYaml } from "yaml";
import { parse as parseJsonc } from "jsonc-parser";
import type { ProviderCatalog, StructuredTurnInput } from "@agent-canvas/shared";
import { resolveClaudeDirectory } from "../claude/claude-profile-config";

export type ClaudeSkill = ProviderCatalog["skills"][number] & {
  userInvocable?: boolean;
  userInvocationOnly?: boolean;
};
function boolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === 1) return true;
  if (value === 0) return false;
  if (typeof value !== "string") return undefined;
  if (["true", "yes", "on", "y"].includes(value.toLowerCase())) return true;
  if (["false", "no", "off", "n"].includes(value.toLowerCase())) return false;
  return undefined;
}
export function claudeConfigDirectory(
  cwd: string,
  env: NodeJS.ProcessEnv,
  homePath?: string,
): string {
  return resolveClaudeDirectory(homePath, {
    homeDirectory: homedir(),
    configurationBaseDirectory: process.cwd(),
    cwd,
    environment: env,
  });
}
export async function discoverClaudeSkills(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<ClaudeSkill[]> {
  const config = claudeConfigDirectory(cwd, env),
    overrides = new Map<string, string>();
  let root: string | undefined;
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    try {
      await access(join(dir, ".git"));
      root = dir;
      break;
    } catch {
      /* Missing or invalid optional native skill/settings entry. */
    }
    if (dirname(dir) === dir) break;
  }
  const managed =
    process.platform === "darwin"
      ? "/Library/Application Support/ClaudeCode/managed-settings.json"
      : process.platform === "win32"
        ? env.PROGRAMDATA
          ? join(env.PROGRAMDATA, "ClaudeCode", "managed-settings.json")
          : undefined
        : "/etc/claude-code/managed-settings.json";
  const settings = [
    join(config, "settings.json"),
    join(cwd, ".claude/settings.json"),
    join(cwd, ".claude/settings.local.json"),
    ...(root && root !== resolve(cwd) ? [join(root, ".claude/settings.local.json")] : []),
    ...(managed ? [managed] : []),
  ];
  for (const path of settings) {
    try {
      const errors: import("jsonc-parser").ParseError[] = [];
      const parsed = parseJsonc(await readFile(path, "utf8"), errors, { allowTrailingComma: true });
      const map = parsed?.skillOverrides;
      if (
        !errors.length &&
        map &&
        typeof map === "object" &&
        !Array.isArray(map) &&
        Object.values(map).every((value) =>
          ["on", "off", "name-only", "user-invocable-only"].includes(String(value)),
        )
      )
        for (const [name, value] of Object.entries(map)) overrides.set(name, String(value));
    } catch {
      /* Missing or invalid optional native skill/settings entry. */
    }
  }
  const skills = new Map<string, ClaudeSkill>();
  for (const directory of [join(config, "skills"), join(cwd, ".claude/skills")]) {
    for (const name of (await readdir(directory).catch(() => [])).sort()) {
      if (skills.has(name)) continue;
      const path = join(directory, name, "SKILL.md");
      try {
        const source = await readFile(path, "utf8"),
          match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
        const meta = match ? parseYaml(match[1]!) : {};
        if (!meta || typeof meta !== "object" || Array.isArray(meta)) continue;
        const override = overrides.get(name);
        skills.set(name, {
          name,
          path,
          enabled: override !== "off",
          ...(typeof meta.description === "string" ? { description: meta.description.trim() } : {}),
          userInvocable: boolean(meta["user-invocable"]) !== false,
          userInvocationOnly:
            boolean(meta["disable-model-invocation"]) === true ||
            override === "user-invocable-only",
        });
      } catch {
        /* Missing or invalid optional native skill/settings entry. */
      }
    }
  }
  return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));
}
export function claudeSkillDispatch(
  input: StructuredTurnInput,
  available: ClaudeSkill[],
): { leadingText?: string; commandText: string } | undefined {
  const known = new Map(
    available
      .filter((skill) => skill.enabled !== false && skill.userInvocable !== false)
      .map((skill) => [skill.name, skill]),
  );
  for (const selected of input.skills ?? [])
    if (known.get(selected.name)?.path !== selected.path)
      throw new Error(`Claude skill ${selected.name} is unavailable or disabled.`);
  let prompt = input.text;
  for (const selected of input.skills ?? [])
    if (
      !new RegExp(
        `(^|\\s)\\$${selected.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$)`,
      ).test(prompt)
    )
      prompt += `\n$${selected.name}`;
  const mentions = [...prompt.matchAll(/(^|\s)\$([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?=\s|$)/g)].filter(
    (match) => known.has(match[2]!),
  );
  const last = mentions.at(-1);
  if (!last) return undefined;
  const start = last.index! + last[1]!.length,
    end = last.index! + last[0].length;
  let leading = prompt.slice(0, start);
  for (const mention of mentions.slice(0, -1).reverse()) {
    const at = mention.index! + mention[1]!.length;
    leading = leading.slice(0, at) + "/" + leading.slice(at + 1);
  }
  return {
    leadingText: leading.trimEnd() || undefined,
    commandText: `/${last[2]}${prompt.slice(end)}`.trimEnd(),
  };
}
