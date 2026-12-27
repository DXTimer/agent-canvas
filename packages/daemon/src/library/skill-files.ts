import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { httpError } from "../http";
import { stableId } from "../system/ids";

export function slugId(value: string) {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || stableId(value)
  );
}

export function safeSkillName(value: string) {
  const id = slugId(value);
  if (!id) throw httpError(400, "Skill name must contain a letter or number.");
  return id;
}

export function readUtf8IfExists(path: string) {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

export function parseSkillFrontmatter(content: string) {
  const match = content.match(/^---\n([\s\S]*?)\n---\n?/);
  const result: Record<string, string> = {};
  if (!match) return result;
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!field) continue;
    result[field[1]] = field[2].trim().replace(/^["']|["']$/g, "");
  }
  return result;
}

export function listRelativeFiles(root: string, base = root): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return listRelativeFiles(path, base);
    if (!entry.isFile()) return [];
    return [relative(base, path)];
  });
}

export function directorySha(root: string) {
  const hash = createHash("sha256");
  for (const file of listRelativeFiles(root).sort()) {
    hash.update(file);
    hash.update("\0");
    hash.update(readFileSync(join(root, file)));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

export function uniquePaths(paths: string[]) {
  return [...new Set(paths.map((path) => resolve(path)))];
}

export function copyDirectoryContents(source: string, target: string) {
  if (!existsSync(source)) throw httpError(404, `Source path does not exist: ${source}`);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  cpSync(source, target, { recursive: true, force: true });
}
