import { constants } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { FilesystemContextRecord } from "@agent-canvas/shared";
import { z } from "zod";
import { httpError } from "../http";

export const workflowProjectInspectionSchema = z
  .object({
    operation: z.enum(["list", "list_files", "read_file"]),
    contextId: z.string().min(1).optional(),
    path: z.string().max(4096).default("."),
    query: z.string().max(200).optional(),
    offset: z.number().int().nonnegative().default(0),
  })
  .strict();

function within(root: string, path: string) {
  const child = relative(root, path);
  return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith("../"));
}

// Inspect source and documentation, not credentials, Git internals or dependency
// trees. Apply this to both the requested path and its resolved symlink target.
function sourcePath(path: string) {
  return !path
    .split(/[\\/]/)
    .some(
      (part) =>
        [".git", "node_modules", ".ssh", ".aws", ".gnupg", ".venv", ".npmrc", ".netrc"].includes(
          part,
        ) ||
        /^\.env(?:\.|$)/i.test(part) ||
        /\.(?:pem|key|p12|pfx)$/i.test(part) ||
        /^(?:credentials|secrets)(?:\.|$)/i.test(part),
    );
}

export function createWorkflowAuthoringProjectAccess({
  hostId,
  listContexts,
  assertPathApproved,
}: {
  hostId: string;
  listContexts: () => FilesystemContextRecord[];
  assertPathApproved: (path: string, action: string) => void;
}) {
  const projectRoot = async (context: FilesystemContextRecord) => {
    if (context.hostId !== hostId || !["repo_main", "repo_worktree"].includes(context.type))
      throw httpError(403, "Choose a project checkout on this authoring host.");
    assertPathApproved(context.path, "Workflow project inspection");
    const root = await realpath(context.path);
    assertPathApproved(root, "Workflow project inspection");
    if (!(await stat(root)).isDirectory()) throw httpError(404, "Project checkout is unavailable.");
    return root;
  };
  const checkedPath = async (root: string, path: string) => {
    if (isAbsolute(path) || !sourcePath(path))
      throw httpError(
        403,
        "Choose a relative project source path; credential files are not exposed.",
      );
    const requested = resolve(root, path);
    if (!within(root, requested)) throw httpError(403, "Path is outside this project checkout.");
    const actual = await realpath(requested);
    if (!within(root, actual) || !sourcePath(relative(root, actual)))
      throw httpError(403, "Path resolves outside project source files.");
    assertPathApproved(actual, "Workflow project inspection");
    return actual;
  };
  return async (input: z.input<typeof workflowProjectInspectionSchema>) => {
    const request = workflowProjectInspectionSchema.parse(input);
    const contexts = listContexts();
    if (request.operation === "list") {
      const projects = [];
      for (const context of contexts) {
        if (
          request.query &&
          !`${context.label} ${context.path}`.toLowerCase().includes(request.query.toLowerCase())
        )
          continue;
        try {
          await projectRoot(context);
          projects.push({
            contextId: context.id,
            name: context.label,
            path: context.path,
            type: context.type,
            branch: context.repo?.branch,
          });
        } catch {
          // Stale or no-longer-approved registrations must not expose files.
        }
      }
      projects.sort(
        (a, b) => a.name.localeCompare(b.name) || a.contextId.localeCompare(b.contextId),
      );
      const page = projects.slice(request.offset, request.offset + 40);
      return {
        hostId,
        projects: page,
        total: projects.length,
        next:
          request.offset + page.length < projects.length
            ? { ...request, offset: request.offset + page.length }
            : null,
      };
    }
    const context = contexts.find((item) => item.id === request.contextId);
    if (!context) throw httpError(404, "Unknown project checkout. List projects first.");
    const root = await projectRoot(context);
    const path = await checkedPath(root, request.path);
    if (request.operation === "list_files") {
      const entries = await readdir(path, { withFileTypes: true });
      const files = [];
      for (const entry of entries) {
        if (request.query && !entry.name.toLowerCase().includes(request.query.toLowerCase()))
          continue;
        try {
          const child = await checkedPath(root, relative(root, resolve(path, entry.name)));
          const info = await stat(child);
          if (info.isFile() || info.isDirectory())
            files.push({
              name: entry.name,
              kind: info.isDirectory() ? "directory" : "file",
              path: relative(root, resolve(path, entry.name)),
            });
        } catch {
          // Apply the same boundary to directory listings and reads.
        }
      }
      files.sort((a, b) => a.name.localeCompare(b.name));
      const page = files.slice(request.offset, request.offset + 40);
      return {
        hostId,
        contextId: context.id,
        path: request.path,
        entries: page,
        total: files.length,
        next:
          request.offset + page.length < files.length
            ? { ...request, offset: request.offset + page.length }
            : null,
      };
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 2 * 1024 * 1024)
        throw httpError(400, "Read a text source file smaller than 2 MiB.");
      const bytes = await file.readFile();
      if (bytes.includes(0)) throw httpError(400, "Binary files are not project source text.");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const content = text.slice(request.offset, request.offset + 8000);
      const nextOffset = request.offset + content.length;
      return {
        hostId,
        contextId: context.id,
        path: request.path,
        offset: request.offset,
        content,
        next: nextOffset < text.length ? { ...request, offset: nextOffset } : null,
      };
    } finally {
      await file.close();
    }
  };
}
