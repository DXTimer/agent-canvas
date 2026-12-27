import { z } from "zod";

export const workflowProposalReadSchema = z
  .object({
    path: z.string().max(2000).default(""),
    offset: z.number().int().nonnegative().default(0),
  })
  .strict();

/** Large candidates and check receipts must not spill to an inaccessible harness file. */
export function readWorkflowProposalForAgent(proposal: unknown, request: unknown = {}) {
  const { path, offset } = workflowProposalReadSchema.parse(request);
  const read = (pointer: string, start = 0) => ({
    tool: "get_workflow_proposal",
    arguments: { path: pointer, ...(start ? { offset: start } : {}) },
  });
  let value = proposal;
  if (path && !path.startsWith("/")) throw new Error("Proposal paths must be JSON pointers.");
  for (const segment of path.split("/").slice(1)) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
      throw new Error("Proposal section is unavailable. Read its parent first.");
    value = (value as Record<string, unknown>)[key];
  }
  if ((JSON.stringify(value)?.length ?? 0) < 9000) return value ?? null;
  const revision = (proposal as { revision?: number }).revision;
  if (typeof value === "string")
    return {
      partial: true,
      revision,
      path,
      text: value.slice(offset, offset + 1000),
      ...(offset + 1000 < value.length ? { next: read(path, offset + 1000) } : {}),
    };
  const entries = Object.entries(value as Record<string, unknown>);
  const page = entries.slice(offset, offset + 6);
  return {
    partial: true,
    revision,
    path,
    type: Array.isArray(value) ? "array" : "object",
    total: entries.length,
    ...(!path
      ? {
          inspect: Object.fromEntries(
            ["executable", "issues", "readiness"]
              .filter((key) => Object.hasOwn(value as object, key))
              .map((key) => [key, read(`/${key}`)]),
          ),
        }
      : {}),
    guidance:
      "Read the returned sections with get_workflow_proposal. Read existing script, harness, and fixture bytes through prepare_workflow_primitive with operation script.read and request {reference,offset:0}, following next requests. These are read requests, not definition fields; never submit them as source. If the revision changes, read the new candidate again before editing.",
    entries: page.map(([key, child]) => ({
      key,
      ...((JSON.stringify(child)?.length ?? 0) <= 500
        ? { value: child ?? null }
        : { read: read(`${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`) }),
    })),
    ...(offset + page.length < entries.length ? { next: read(path, offset + page.length) } : {}),
  };
}
