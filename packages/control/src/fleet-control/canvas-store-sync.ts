import type {
  CanvasFrameRecord,
  CanvasGraphNodeRecord,
  CanvasLinkRecord,
} from "@agent-canvas/shared";
import type { FleetSnapshot } from "../data/store";
import type { CanvasNode, Frame, Link, Session, Status } from "./types";
import {
  indexSessionsById,
  localCanvasModelFromRecords,
  referencedSessionDigest,
} from "./canvas-records";

type StatusMeta = Record<Status, { glyph: string; color: string }>;

/**
 * Change-detection state for the canvas projection.
 *
 * The canvas slices of `FleetSnapshot` are only ever replaced immutably — by
 * `replaceCanvasGraphSnapshot` (canvas graph load) and by
 * `mergeBootstrapSnapshot` (full bootstrap); nothing mutates the arrays or the
 * records in place — so reference identity is a sound "the graph did not
 * change" signal, and it costs nothing on a store emit.
 *
 * Identity alone is not sufficient, though: the session cards read their glyph,
 * colour, title and subtitle out of the session list, which lives in a
 * different slice entirely. `sessionDigest` covers exactly those reads (see
 * `referencedSessionDigest`) so a status flip alone rebuilds the model.
 */
export type CanvasSyncState = {
  canvasId: string;
  /** Snapshot slices this projection was built from, compared by identity. */
  canvasNodes: readonly CanvasGraphNodeRecord[];
  canvasLinks: readonly CanvasLinkRecord[];
  canvasFrames: readonly CanvasFrameRecord[];
  /** The `canvasNodes` entries for `canvasId`, kept so an unchanged slice need not be refiltered. */
  nodesForCanvas: CanvasGraphNodeRecord[];
  sessionDigest: string;
};

export type SyncedCanvasModel = {
  syncState: CanvasSyncState;
  nodes: CanvasNode[];
  nodePos: Record<string, { x: number; y: number }>;
  nodeSize: Record<string, number>;
  links: Link[];
  frames: Frame[];
};

export function syncedCanvasModelFromSnapshot({
  canvasId,
  snapshot,
  sessions,
  statusMeta,
  currentSyncState,
}: {
  canvasId: string;
  snapshot: FleetSnapshot;
  sessions: Session[];
  statusMeta: StatusMeta;
  currentSyncState: CanvasSyncState | null;
}): SyncedCanvasModel | null {
  const graphUnchanged =
    currentSyncState !== null &&
    currentSyncState.canvasId === canvasId &&
    currentSyncState.canvasNodes === snapshot.canvasNodes &&
    currentSyncState.canvasLinks === snapshot.canvasLinks &&
    currentSyncState.canvasFrames === snapshot.canvasFrames;

  const nodesForCanvas = graphUnchanged
    ? currentSyncState.nodesForCanvas
    : snapshot.canvasNodes.filter((node) => node.canvasId === canvasId);
  const sessionsById = indexSessionsById(sessions);
  const sessionDigest = referencedSessionDigest(nodesForCanvas, sessionsById);

  if (graphUnchanged && sessionDigest === currentSyncState.sessionDigest) return null;

  const linksForCanvas = snapshot.canvasLinks.filter((link) => link.canvasId === canvasId);
  const framesForCanvas = snapshot.canvasFrames.filter((frame) => frame.canvasId === canvasId);

  return {
    syncState: {
      canvasId,
      canvasNodes: snapshot.canvasNodes,
      canvasLinks: snapshot.canvasLinks,
      canvasFrames: snapshot.canvasFrames,
      nodesForCanvas,
      sessionDigest,
    },
    ...localCanvasModelFromRecords(
      nodesForCanvas,
      linksForCanvas,
      framesForCanvas,
      sessionsById,
      statusMeta,
    ),
  };
}
