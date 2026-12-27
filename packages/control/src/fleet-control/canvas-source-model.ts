import type { DataConnectionRecord, SourceItemRecord } from "@agent-canvas/shared";
import { sourceStatusInfo } from "./source-browser-model";

export type CanvasSourcePickerRow = {
  id: string;
  title: string;
  kind: string;
  connectionLabel: string;
  statusLabel: string;
  statusTone: ReturnType<typeof sourceStatusInfo>["tone"];
  revisionLabel: string;
  ready: boolean;
  placed: boolean;
};

export function canvasSourcePickerRows(
  sources: SourceItemRecord[],
  connections: DataConnectionRecord[],
  query: string,
  placedSourceItemIds: string[],
): CanvasSourcePickerRow[] {
  const connectionById = new Map(connections.map((connection) => [connection.id, connection]));
  const placed = new Set(placedSourceItemIds);
  const normalized = query.trim().toLowerCase();
  return sources
    .filter((source) => source.state !== "deleted")
    .filter((source) => {
      if (!normalized) return true;
      const connection = connectionById.get(source.connectionId);
      return `${source.title} ${source.kind} ${connection?.label ?? ""} ${source.state}`
        .toLowerCase()
        .includes(normalized);
    })
    .map((source) => {
      const status = sourceStatusInfo(source.state);
      return {
        id: source.id,
        title: source.title,
        kind: source.kind.replaceAll("-", " "),
        connectionLabel: connectionById.get(source.connectionId)?.label ?? "Unknown connection",
        statusLabel: status.label,
        statusTone: status.tone,
        revisionLabel: source.currentRevisionId?.slice(0, 8) ?? "Not captured",
        ready: Boolean(source.currentRevisionId),
        placed: placed.has(source.id),
      };
    })
    .sort(
      (left, right) =>
        Number(left.placed) - Number(right.placed) || left.title.localeCompare(right.title),
    );
}

export type CanvasSourceDetail = {
  sourceItemId: string;
  revisionId: string;
  connectionLabel: string;
  connectionId: string;
  sourceKind: string;
  sourceState: string;
  sensitivity: string;
  trustLevel: string;
  captureMode: string;
  capturedAt: string;
  representationCount: number;
  totalBytes: number;
  fileName: string;
  mediaType: string;
  contentHash: string;
  externalUrl: string;
  revisionPolicy: "follow_current" | "pinned";
  currentRevisionId: string;
  newerRevisionAvailable: boolean;
  originAvailability: string;
  processingState: string;
};

export function canvasSourceDetail(
  metadata: Record<string, unknown> | undefined,
): CanvasSourceDetail | undefined {
  const sourceItemId = textValue(metadata?.sourceItemId);
  if (!sourceItemId) return undefined;
  const currentRevisionId = textValue(metadata?.sourceRevisionId);
  const revisionPolicy = metadata?.sourceRevisionPolicy === "pinned" ? "pinned" : "follow_current";
  const pinnedRevisionId = textValue(metadata?.pinnedSourceRevisionId);
  const revisionId =
    revisionPolicy === "pinned" && pinnedRevisionId ? pinnedRevisionId : currentRevisionId;
  const pinned = revisionPolicy === "pinned";
  return {
    sourceItemId,
    revisionId,
    connectionLabel: textValue(metadata?.connectionLabel),
    connectionId: textValue(metadata?.connectionId),
    sourceKind: textValue(metadata?.sourceKind),
    sourceState: textValue(metadata?.sourceState),
    sensitivity: textValue(metadata?.sensitivity),
    trustLevel: textValue(metadata?.trustLevel),
    captureMode: textValue(metadata?.captureMode),
    capturedAt: textValue(metadata?.capturedAt),
    representationCount: numberValue(metadata?.representationCount),
    totalBytes: numberValue(metadata?.totalBytes),
    fileName:
      (pinned ? textValue(metadata?.pinnedSourceFileName) : "") || textValue(metadata?.fileName),
    mediaType:
      (pinned ? textValue(metadata?.pinnedSourceMediaType) : "") || textValue(metadata?.mediaType),
    contentHash:
      (pinned ? textValue(metadata?.pinnedSourceContentHash) : "") ||
      textValue(metadata?.contentHash),
    externalUrl: textValue(metadata?.externalUrl),
    revisionPolicy,
    currentRevisionId,
    newerRevisionAvailable:
      revisionPolicy === "pinned" &&
      Boolean(pinnedRevisionId) &&
      Boolean(currentRevisionId) &&
      pinnedRevisionId !== currentRevisionId,
    originAvailability: textValue(metadata?.originAvailability),
    processingState: textValue(metadata?.processingState),
  };
}

function textValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
