import { createHash } from "node:crypto";
import type {
  ContextWorkOutputKind,
  CreateContextWorkOutputRequest,
  PromoteContextWorkOutputRequest,
} from "@agent-canvas/shared";
import type { createContentStore } from "../external-data/content-store";
import type { createContextWorkActions } from "./actions";

export type AgentOutputCaptureRequest = {
  sessionId?: string;
  kind: ContextWorkOutputKind;
  title: string;
  content: string;
  mediaType: "text/plain" | "text/markdown" | "application/json";
  metadata: Record<string, unknown>;
  promote?: PromoteContextWorkOutputRequest;
};

export function createAgentOutputCapture({
  contentStore,
  actions,
}: {
  contentStore: Pick<ReturnType<typeof createContentStore>, "putBytes">;
  actions: Pick<
    ReturnType<typeof createContextWorkActions>,
    "validateOutputAsAgent" | "recordOutputAsAgent" | "promoteOutputAsAgent"
  >;
}) {
  return async function captureAgentOutput(
    sessionId: string,
    runId: string,
    request: AgentOutputCaptureRequest,
  ) {
    const bytes = new TextEncoder().encode(request.content);
    if (bytes.byteLength > 1024 * 1024) {
      throw new Error("Agent-captured work output exceeds 1 MiB.");
    }
    if (request.mediaType === "application/json") {
      try {
        JSON.parse(request.content);
      } catch {
        throw new Error("Agent-captured JSON output is invalid.");
      }
    }
    const contentSha256 = createHash("sha256").update(bytes).digest("hex");
    const outputRequest: CreateContextWorkOutputRequest = {
      sessionId: request.sessionId,
      kind: request.kind,
      title: request.title,
      contentRef: `agent-canvas://blobs/${contentSha256}`,
      contentSha256,
      metadata: {
        ...request.metadata,
        mediaType: request.mediaType,
        sizeBytes: bytes.byteLength,
        capturedByAgentSessionId: sessionId,
      },
    };

    // Reject forged run ownership and malformed provenance before retaining bytes.
    actions.validateOutputAsAgent(sessionId, runId, outputRequest);
    const blob = await contentStore.putBytes(bytes, request.mediaType);
    if (blob.sha256 !== contentSha256) {
      throw new Error("Agent-captured output failed content-address verification.");
    }
    const output = actions.recordOutputAsAgent(sessionId, runId, outputRequest);
    const promoted = request.promote
      ? await actions.promoteOutputAsAgent(sessionId, runId, output.id, request.promote)
      : undefined;
    return { output: promoted ?? output, promoted: Boolean(promoted) };
  };
}
