export const DIRECTLY_EDITABLE_IMAGE_MEDIA_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export type ManagedImageEditorTarget = {
  presentationId: string;
  title: string;
  sourceItemId: string;
  parentRevisionId: string;
  currentRevisionId: string;
  revisionPolicy: "follow_current" | "pinned";
  primaryResourceId: string;
  primaryUrl: string;
  fileName: string;
  mediaType: string;
  saveMode: "update_source" | "create_copy";
};

export const MANAGED_IMAGE_EDITOR_REQUEST_EVENT = "agent-canvas:managed-image-editor-request";

export function requestManagedImageEditor(presentationId: string) {
  window.dispatchEvent(
    new CustomEvent(MANAGED_IMAGE_EDITOR_REQUEST_EVENT, { detail: { presentationId } }),
  );
}

export function subscribeManagedImageEditorRequests(handler: (presentationId: string) => void) {
  const listener = (event: Event) => {
    const presentationId = text(
      (event as CustomEvent<{ presentationId?: unknown }>).detail?.presentationId,
    );
    if (presentationId) handler(presentationId);
  };
  window.addEventListener(MANAGED_IMAGE_EDITOR_REQUEST_EVENT, listener);
  return () => window.removeEventListener(MANAGED_IMAGE_EDITOR_REQUEST_EVENT, listener);
}

export function managedImageEditorTargetForPresentation(
  nodes: ReadonlyArray<{
    id: string;
    title: string;
    richCard?: unknown;
  }>,
  presentationId: string,
) {
  const node = nodes.find((candidate) => candidate.id === presentationId);
  if (!node) return undefined;
  const richCard =
    node.richCard && typeof node.richCard === "object"
      ? (node.richCard as Record<string, unknown>)
      : (node as unknown as Record<string, unknown>);
  return managedImageEditorTarget(richCard, node.id, node.title);
}

export function managedImageEditorTarget(
  richCard: Record<string, unknown>,
  presentationId: string,
  title: string,
): ManagedImageEditorTarget | undefined {
  const sourceItemId = text(richCard.sourceItemId);
  const parentRevisionId = text(richCard.sourceRevisionId);
  const currentRevisionId = text(richCard.sourceCurrentRevisionId);
  const primaryResourceId = text(richCard.sourcePrimaryResourceId);
  const primaryUrl = text(richCard.primaryDataUrl);
  const mediaType = text(richCard.primaryMediaType).toLowerCase();
  const connectionId = text(richCard.sourceConnectionId);
  if (
    richCard.isSource !== true ||
    richCard.presentationFamily !== "image" ||
    !sourceItemId ||
    !parentRevisionId ||
    !currentRevisionId ||
    !primaryResourceId ||
    !primaryUrl ||
    connectionId !== "system:uploads" ||
    !DIRECTLY_EDITABLE_IMAGE_MEDIA_TYPES.has(mediaType)
  ) {
    return undefined;
  }
  const revisionPolicy =
    richCard.sourceRevisionPolicyValue === "pinned" ? "pinned" : "follow_current";
  return {
    presentationId,
    title,
    sourceItemId,
    parentRevisionId,
    currentRevisionId,
    revisionPolicy,
    primaryResourceId,
    primaryUrl,
    fileName: text(richCard.sourceFileName) || title,
    mediaType,
    saveMode:
      revisionPolicy === "pinned" && parentRevisionId !== currentRevisionId
        ? "create_copy"
        : "update_source",
  };
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}
