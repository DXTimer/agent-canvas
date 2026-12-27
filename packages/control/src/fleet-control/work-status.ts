import type { WorkSummary } from "@agent-canvas/shared";
export type WorkGroup = "needs" | "running" | "done";
/** Group for a work summary from the work list. */
export function workGroup(item: WorkSummary): WorkGroup {
  const session = item.session?.status;
  const decision = item.attention.items.some((attention) => attention.type !== "review_ready");
  if (
    decision ||
    session === "needs_attention" ||
    session === "failed" ||
    item.latestLaunch?.phase === "failed"
  )
    return "needs";
  if (session === "finished" || session === "archived" || session === "stopped") return "done";
  return "running";
}

/** One line saying what is happening, in words a person scans. */
export function workLine(item: WorkSummary): string {
  const attention = item.attention.items[0];
  if (attention) return attention.title;
  if (item.latestLaunch && item.latestLaunch.phase !== "ready")
    return item.latestLaunch.phase.replaceAll("_", " ");
  if (item.session?.status === "finished")
    return "Worker reported completion · verification pending";
  if (item.session) return item.session.status.replaceAll("_", " ");
  return item.kind;
}
