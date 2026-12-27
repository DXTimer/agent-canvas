import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { httpError } from "../http";
import { listRelativeFiles } from "./skill-files";
import type { SkillPayload } from "./local-discovery";
import type { LibraryManagedSkill } from "@agent-canvas/shared";

function managedSkillRoot(dataDir: string) {
  return join(dataDir, "library", "managed-skills");
}

function validatedAssetId(assetId: string) {
  const trimmed = assetId.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[\\/]/.test(trimmed)) {
    throw httpError(400, `Unsafe managed skill asset id: ${assetId}`);
  }
  return trimmed;
}

export function managedSkillAssetPath(dataDir: string, assetId: string) {
  const id = validatedAssetId(assetId);
  const index = join(dataDir, "library", "skills-manager-assets.json");
  if (existsSync(index)) {
    const entry = (JSON.parse(readFileSync(index, "utf8")) as Record<string, { path: string }>)[id];
    if (entry) return entry.path;
  }
  return join(managedSkillRoot(dataDir), id);
}

function validatedRelativePath(path: string) {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  if (isAbsolute(path) || !parts.length || parts.some((part) => part === ".." || part === ".")) {
    throw httpError(400, `Unsafe managed skill file path: ${path}`);
  }
  return parts.join("/");
}

export function writeManagedSkillPayload({
  dataDir,
  assetId,
  payload,
  replace,
}: {
  dataDir: string;
  assetId: string;
  payload: SkillPayload;
  replace: boolean;
}) {
  const safeAssetId = validatedAssetId(assetId);
  if (
    managedSkillAssetPath(dataDir, safeAssetId) !== join(managedSkillRoot(dataDir), safeAssetId)
  ) {
    throw httpError(409, "This canonical skill is managed in Skills Manager. Update it there.");
  }
  const root = managedSkillRoot(dataDir);
  const target = managedSkillAssetPath(dataDir, safeAssetId);
  const staging = join(root, `.staging-${safeAssetId}-${randomUUID()}`);
  const backup = join(root, `.backup-${safeAssetId}-${randomUUID()}`);
  mkdirSync(staging, { recursive: true });
  try {
    for (const file of payload.files) {
      const relativePath = validatedRelativePath(file.path);
      const output = join(staging, relativePath);
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, Buffer.from(file.content, "base64"));
    }
    if (existsSync(target)) {
      if (!replace) throw httpError(409, `Managed skill storage already exists: ${assetId}`);
      renameSync(target, backup);
    }
    try {
      renameSync(staging, target);
      if (existsSync(backup)) rmSync(backup, { recursive: true, force: true });
    } catch (error) {
      if (existsSync(backup) && !existsSync(target)) renameSync(backup, target);
      throw error;
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  }
}

export function readManagedSkillPayload(dataDir: string, asset: LibraryManagedSkill): SkillPayload {
  const root = managedSkillAssetPath(dataDir, asset.id);
  if (
    root !== join(managedSkillRoot(dataDir), validatedAssetId(asset.id)) &&
    (!existsSync(join(root, "SKILL.md")) ||
      JSON.stringify(listRelativeFiles(root).sort()) !== JSON.stringify([...asset.files].sort()))
  )
    throw httpError(
      409,
      "Canonical skill files changed. Refresh Library → Skills before starting this session.",
    );
  const files = asset.files.map((path) => {
    const relativePath = validatedRelativePath(path);
    const filePath = join(root, relativePath);
    if (!existsSync(filePath)) throw httpError(409, `Managed skill file is missing: ${path}`);
    return { path: relativePath, content: readFileSync(filePath).toString("base64") };
  });
  if (root !== join(managedSkillRoot(dataDir), validatedAssetId(asset.id))) {
    // Hash the exact captured bytes returned to the session, never a second read.
    const digest = createHash("sha256");
    for (const file of files
      .map((file, index) => ({ path: asset.files[index]!, content: file.content }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
      digest.update(file.path);
      digest.update("\0");
      digest.update(Buffer.from(file.content, "base64"));
      digest.update("\0");
    }
    if (digest.digest("hex").slice(0, 12) !== asset.revision)
      throw httpError(
        409,
        "Canonical skill content changed. Refresh Library → Skills before starting this session.",
      );
  }
  return { name: asset.name, desc: asset.desc, files };
}
