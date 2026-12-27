import type {
  ApprovalAdapterResult,
  ApprovalLifecycleRecord,
  ApprovalOccurrence,
  RespondToApprovalRequest,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import type { RuntimeEventCommit } from "./runtime-event-commit";
import type { DbClient } from "../db/worker/db-client";
import { httpError } from "../http";

export function createApprovalLifecycleService(options: {
  client: DbClient;
  now: () => string;
  respond: (
    session: SessionRecord,
    request: RespondToApprovalRequest,
    occurrence: ApprovalOccurrence,
  ) => ApprovalAdapterResult | Promise<ApprovalAdapterResult>;
  publish: (event: RuntimeEvent, sequence: number, committed?: RuntimeEventCommit) => void;
  applyAttention: (approval: ApprovalLifecycleRecord) => void | Promise<void>;
}) {
  return async (
    session: SessionRecord,
    request: RespondToApprovalRequest,
  ): Promise<ApprovalLifecycleRecord> => {
    const begun = await options.client.call("begin_approval_action", {
      sessionId: session.id,
      request,
      at: options.now(),
    });
    if (begun.status === "replayed") {
      // Repair a crash after receipt commit but before the attention projection.
      // This is idempotent and must never dispatch another provider write.
      await options.applyAttention(begun.approval);
      return begun.approval;
    }
    if (begun.status !== "dispatch")
      throw httpError(
        begun.status === "identity_required" ? 422 : 409,
        `Approval response refused: ${begun.status}. Refresh the authoritative approval state.`,
      );
    options.publish(begun.event, begun.sequence, begun.committed);
    await options.applyAttention(begun.approval);
    let result: ApprovalAdapterResult;
    try {
      result = await options.respond(session, request, {
        approvalId: begun.approval.approvalId,
        bindingId: begun.approval.bindingId,
      });
      if (!result || !["accepted", "stale", "not_found"].includes(result.status))
        throw new Error("Adapter did not acknowledge the request");
    } catch {
      // Intent is already durable. A throw may occur after a transport write;
      // retaining delivery_unknown forbids an unsafe automatic retry.
      throw httpError(
        409,
        "Approval delivery is unknown. Do not retry the provider action automatically.",
      );
    }
    const finished = await options.client.call("finish_approval_action", {
      approvalId: begun.approval.approvalId,
      actionId: request.actionId!,
      status: result.status,
      at: options.now(),
    });
    options.publish(finished.event, finished.sequence, finished.committed);
    await options.applyAttention(finished.approval);
    if (result.status !== "accepted")
      throw httpError(409, `Approval request is unavailable: ${result.status}.`);
    return finished.approval;
  };
}
