import type {
  CanvasNodeRecord,
  NormalizedEventRecord,
  SessionRecord,
  SessionReviewResponse,
} from "@agent-canvas/shared";
import { objectRecord, stringFromRecord } from "../system/records";

export function canvasNodeRunBelongsToSession(node: CanvasNodeRecord, sessionId: string) {
  const aiRun = objectRecord(objectRecord(node.metadata).aiRun);
  return stringFromRecord(aiRun, "sessionId") === sessionId;
}

export function finalizedCanvasNodeRunPatch({
  node,
  session,
  review,
  finishedAt,
}: {
  node: CanvasNodeRecord;
  session: SessionRecord;
  review: SessionReviewResponse;
  finishedAt: string;
}) {
  const aiRun = objectRecord(objectRecord(node.metadata).aiRun);
  return {
    aiRun: {
      ...aiRun,
      state: session.status === "finished" ? "finished" : "failed",
      finishedAt,
      finalSummary: review.summary,
      lastMessage: review.lastMessage,
      changedPaths: review.changedPaths,
      artifacts: review.artifacts,
      errors: review.errors.map((event) => event.summary),
      warnings: review.warnings.map((event) => event.summary),
    },
  };
}

export function canvasArtifactEvents(events: NormalizedEventRecord[]) {
  // A file mutation is an execution effect, not evidence that the harness
  // declared a durable artifact. Only an explicit artifact event may enter this
  // legacy normalized-output path; structured providers use harness outputs.
  return events.filter((event) => event.type === "artifact_produced");
}
