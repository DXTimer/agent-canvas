import type {
  ContextWorkOutputRecord,
  PromoteContextWorkOutputRequest,
} from "@agent-canvas/shared";
import type { createExternalDataActions } from "../external-data/actions";
import type { createCaptureStore } from "../external-data/capture-store";
import type { ReturnTypeOfContentStore } from "../external-data/types";

export function createWorkOutputPromotion({
  externalDataActions,
  captureStore,
  contentStore,
}: {
  externalDataActions: ReturnType<typeof createExternalDataActions>;
  captureStore: ReturnType<typeof createCaptureStore>;
  contentStore: ReturnTypeOfContentStore;
}) {
  return async (output: ContextWorkOutputRecord, request: PromoteContextWorkOutputRequest) => {
    const connectionId = "agent-canvas-work-outputs";
    if (!externalDataActions.getConnection(connectionId)) {
      externalDataActions.createConnection({
        id: connectionId,
        kind: "agent-canvas-work",
        label: "Agent Canvas work outputs",
        syncPolicy: { managed: true },
      });
    }
    const blob = contentStore.get(output.contentSha256);
    if (!blob || !(await contentStore.verify(output.contentSha256))) {
      throw new Error("The work output's managed content blob is unavailable or corrupt.");
    }
    return captureStore.persist({
      connectionId,
      externalId: output.id,
      kind: `work-${output.kind}`,
      title: output.title,
      externalRevision: output.contentSha256,
      metadata: {
        summary: `${output.kind} produced by context-enabled work`,
        workRunId: output.runId,
        workOutputId: output.id,
        outputKind: output.kind,
        originalContentRef: output.contentRef,
      },
      representations: [
        {
          blobSha256: output.contentSha256,
          mediaType: blob.mediaType,
          fileName: `${output.id}.artifact`,
          role: "primary",
        },
      ],
      trustLevel: "user",
      sensitivity: request.sensitivity ?? "internal",
      canvasId: request.canvasId,
      position: request.position,
    });
  };
}
