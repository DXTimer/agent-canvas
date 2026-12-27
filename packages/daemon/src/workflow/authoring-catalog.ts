import { z } from "zod";

export const workflowAuthoringCatalogKinds = [
  "environments",
  "handlers",
  "reusableWorkflows",
  "connections",
  "runtimes",
] as const;
export type WorkflowAuthoringCatalogKind = (typeof workflowAuthoringCatalogKinds)[number];
export type WorkflowAuthoringCatalogEntry = {
  key: string;
  summary: Record<string, unknown>;
  value: unknown;
};
const escapePointer = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
const requestSchema = z
  .object({
    kind: z.enum(workflowAuthoringCatalogKinds),
    key: z.string().min(1).optional(),
    path: z.string().max(2000).default(""),
    offset: z.number().int().nonnegative().default(0),
  })
  .strict();

/** Catalog records can contain arbitrary schemas. Every page remains directly readable. */
export function readWorkflowAuthoringCatalog(
  entries: WorkflowAuthoringCatalogEntry[],
  request: unknown,
) {
  const { kind, key, path, offset } = requestSchema.parse(request);
  const read = (parts: Record<string, unknown>) => ({
    operation: "catalog",
    request: { kind, ...parts },
  });
  if (!key) {
    if (path) throw new Error("Select a catalog record before reading a section.");
    const page = entries.slice(offset, offset + 5);
    return {
      kind,
      total: entries.length,
      items: page.map((entry) => ({
        key: entry.key,
        summary: entry.summary,
        read: read({ key: entry.key }),
      })),
      ...(offset + page.length < entries.length
        ? { next: read({ offset: offset + page.length }) }
        : {}),
    };
  }
  const entry = entries.find((entry) => entry.key === key);
  if (!entry) throw new Error("This catalog entry is unavailable. Refresh the catalog.");
  let value = entry.value;
  if (path && !path.startsWith("/")) throw new Error("Catalog paths must be JSON pointers.");
  for (const segment of path.split("/").slice(1)) {
    const name = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!value || typeof value !== "object" || !Object.hasOwn(value, name))
      throw new Error("Catalog section does not exist. Read its parent first.");
    value = (value as Record<string, unknown>)[name];
  }
  if ((JSON.stringify(value)?.length ?? 0) <= 8000)
    return { kind, key, path, value: value ?? null };
  if (typeof value === "string")
    return {
      kind,
      key,
      path,
      text: value.slice(offset, offset + 4000),
      ...(offset + 4000 < value.length ? { next: read({ key, path, offset: offset + 4000 }) } : {}),
    };
  const children = Object.entries(value as Record<string, unknown>);
  const page = children.slice(offset, offset + 8);
  return {
    kind,
    key,
    path,
    type: Array.isArray(value) ? "array" : "object",
    total: children.length,
    entries: page.map(([name, child]) => ({
      name,
      ...((JSON.stringify(child)?.length ?? 0) < 500
        ? { value: child ?? null }
        : { read: read({ key, path: `${path}/${escapePointer(name)}` }) }),
    })),
    ...(offset + page.length < children.length
      ? { next: read({ key, path, offset: offset + page.length }) }
      : {}),
  };
}

export function workflowAuthoringCatalogEntry(
  kind: WorkflowAuthoringCatalogKind,
  value: unknown,
): WorkflowAuthoringCatalogEntry {
  const metadata = value as {
    id?: string;
    version?: number;
    bindingId?: string;
    reference?: { workflowId: string; version: number; digest: string };
    title?: string;
    status?: string;
    integrationId?: string;
    hostId?: string;
    expiresAt?: string;
    profile?: { runtime: string; execution: { kind: string } };
  };
  const identity =
    kind === "reusableWorkflows"
      ? metadata.reference
      : kind === "connections"
        ? { bindingId: metadata.bindingId }
        : { id: metadata.id, version: metadata.version };
  const summary = Object.fromEntries(
    Object.entries({
      ...identity,
      title: metadata.title?.slice(0, 240),
      status: metadata.status,
      runtime: metadata.profile?.runtime,
      execution: metadata.profile?.execution.kind,
      integrationId: metadata.integrationId,
      hostId: metadata.hostId,
      expiresAt: metadata.expiresAt,
    }).filter(([, field]) => field !== undefined),
  );
  return { key: JSON.stringify(identity), summary, value };
}
