import type { SessionTimelineModel } from "./session-timeline-model";

// Pure view-models for the right-panel PLAN and FILES surfaces. Both derive
// purely from the already-folded SessionTimelineModel (same timeline in => same
// surface out), so they are safe to recompute on every render and to key by
// array index in React. The DIFF and PREVIEW surfaces are deferred (see
// docs/plans/session-rich-view-plan.md) and have no model here.

export type PlanSurfaceStep = {
  text: string;
  status: string;
  done: boolean;
};

export type PlanSurfaceModel = {
  title: string;
  schema: string;
  explanation?: string;
  steps: PlanSurfaceStep[];
  total: number;
  completed: number;
};

// A plan step counts as done for both "completed" (our RuntimeEvent status) and
// "done" (some providers emit this), matching SessionRichView's PlanChecklist.
function isPlanStepDone(status: string): boolean {
  return status === "completed" || status === "done";
}

// The PLAN surface: the session's current plan as a persistent checklist. Reads
// deriveSessionTimeline().plan.entries (text + status). An absent plan yields an
// empty step list so the surface can render its empty state.
export function derivePlanSurface(timeline: SessionTimelineModel): PlanSurfaceModel {
  const entries = timeline.plan?.entries ?? [];
  const steps: PlanSurfaceStep[] = entries.map((entry) => ({
    text: entry.text,
    status: entry.status,
    done: isPlanStepDone(entry.status),
  }));
  return {
    title: timeline.plan?.title ?? "Plan",
    schema: timeline.plan?.schema ?? "",
    explanation: timeline.plan?.explanation,
    steps,
    total: steps.length,
    completed: steps.reduce((count, step) => count + (step.done ? 1 : 0), 0),
  };
}

export type FileChangeKind = "created" | "modified" | "deleted";

export type ChangedFileEntry = {
  path: string;
  changeKind: FileChangeKind;
};

// The FILES surface: a changed-files list derived from the timeline's
// file_changed entries (path + created/modified/deleted), DEDUPED by path so a
// file touched several times in a turn appears once. The latest change wins for
// the badge; a path keeps its first-seen position so the list does not reshuffle
// as edits stream in (Map preserves first-insertion order per key while the
// value is overwritten).
export function deriveChangedFilesSurface(timeline: SessionTimelineModel): ChangedFileEntry[] {
  const byPath = new Map<string, FileChangeKind>();
  for (const entry of timeline.entries) {
    if (entry.kind !== "file_changed") continue;
    byPath.set(entry.path, entry.changeKind);
  }
  return Array.from(byPath, ([path, changeKind]) => ({ path, changeKind }));
}
