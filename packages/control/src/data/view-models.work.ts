import type { WorkItem, WorkSummary } from "@agent-canvas/shared";

export function toWorkVM(item: WorkItem | WorkSummary) {
  const worker = item.agentRole
    ? item.agentRole === "worker"
    : Boolean(
        item.session &&
          (("launch" in item && item.launch) ||
            ("launches" in item && item.launches.items.length)),
      );
  return {
    title: item.title,
    roleLabel: worker ? "Worker" : "Role unknown",
    missing: item.relationshipIssues?.length
      ? item.relationshipIssues
      : worker
        ? []
        : ["No durable worker relationship is recorded."],
    relationshipLabel:
      item.relationship === "delegated" ? "Delegated by Maestro" : "Discovered work",
    workerStatus: worker && item.session ? item.session.status.replaceAll("_", " ") : "Not recorded",
  };
}
