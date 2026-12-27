import { open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ConversationContextPreview } from "@agent-canvas/shared";
import { httpError } from "../http";

const PREVIEW_BYTES = 32 * 1024;
const PREVIEW_LINES = 120;

async function readPreview(path: string): Promise<ConversationContextPreview> {
  const info = await stat(path);
  if (info.isDirectory()) {
    const entries = (await readdir(path, { withFileTypes: true }))
      .filter((entry) => ![".git", "node_modules"].includes(entry.name))
      .sort(
        (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
      );
    return {
      kind: "directory",
      text: entries
        .slice(0, 50)
        .map((entry) => `${entry.name}${entry.isDirectory() ? "/" : ""}`)
        .join("\n"),
      message: entries.length ? undefined : "This folder is empty.",
      truncated: entries.length > 50,
    };
  }
  if (!info.isFile()) return { kind: "unavailable", message: "This item has no text preview." };
  const file = await open(path, "r");
  try {
    const bytes = Buffer.alloc(PREVIEW_BYTES + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const truncated = bytesRead > PREVIEW_BYTES;
    const sample = bytes.subarray(0, Math.min(bytesRead, PREVIEW_BYTES));
    if (sample.includes(0))
      return { kind: "unavailable", sizeBytes: info.size, message: "This is a binary file." };
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: truncated });
    } catch {
      return {
        kind: "unavailable",
        sizeBytes: info.size,
        message: "This file has no UTF-8 text preview.",
      };
    }
    const lines = text.split("\n");
    return {
      kind: "text",
      text: lines.slice(0, PREVIEW_LINES).join("\n"),
      sizeBytes: info.size,
      truncated: truncated || lines.length > PREVIEW_LINES,
    };
  } finally {
    await file.close();
  }
}

function previewError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR")
    throw httpError(404, "This context is no longer available.");
  if (code === "EACCES" || code === "EPERM")
    throw httpError(403, "This context cannot be read on its host.");
  throw error;
}

export async function workspaceContextPreview(root: string, path: string) {
  if (!path || path.length > 4096 || path.includes("\0") || isAbsolute(path))
    throw httpError(400, "Choose a relative workspace path.");
  try {
    const workspace = await realpath(root);
    const target = await realpath(resolve(workspace, path));
    const fromRoot = relative(workspace, target);
    if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot))
      throw httpError(403, "Context previews must stay within the workspace.");
    return await readPreview(target);
  } catch (error) {
    return previewError(error);
  }
}

/** Only call with a path selected from the server's provider catalog. */
export async function catalogSkillPreview(path: string, workspace: string) {
  try {
    const target = await realpath(resolve(workspace, path));
    return await readPreview(
      (await stat(target)).isDirectory() ? join(target, "SKILL.md") : target,
    );
  } catch (error) {
    return previewError(error);
  }
}
