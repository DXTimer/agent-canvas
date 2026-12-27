import { describe, expect, test } from "bun:test";
import type { DataConnectionRecord, SourceItemRecord } from "@agent-canvas/shared";
import { canvasSourceDetail, canvasSourcePickerRows } from "./canvas-source-model";

const connection = {
  id: "connection-1",
  kind: "local-files",
  label: "Product files",
} as DataConnectionRecord;

const sources = [
  {
    id: "roadmap",
    connectionId: connection.id,
    title: "Product roadmap",
    kind: "file",
    state: "ready_on_main",
    currentRevisionId: "revision-roadmap",
  },
  {
    id: "runbook",
    connectionId: connection.id,
    title: "Incident runbook",
    kind: "notion-page",
    state: "metadata_only",
  },
  {
    id: "deleted",
    connectionId: connection.id,
    title: "Deleted source",
    kind: "file",
    state: "deleted",
    currentRevisionId: "revision-deleted",
  },
] as SourceItemRecord[];

describe("canvas source model", () => {
  test("filters source rows and keeps already-placed sources visible", () => {
    expect(canvasSourcePickerRows(sources, [connection], "roadmap", ["roadmap"])).toEqual([
      expect.objectContaining({
        id: "roadmap",
        connectionLabel: "Product files",
        statusLabel: "Ready",
        revisionLabel: "revision",
        ready: true,
        placed: true,
      }),
    ]);
  });

  test("never offers soft-deleted sources for normal canvas placement", () => {
    expect(canvasSourcePickerRows(sources, [connection], "", [])).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "deleted" })]),
    );
  });

  test("normalizes persisted source provenance for canvas details", () => {
    expect(
      canvasSourceDetail({
        sourceItemId: "roadmap",
        sourceRevisionId: "revision-roadmap",
        connectionLabel: "Product files",
        sourceState: "ready_on_main",
        captureMode: "managed_copy",
        sensitivity: "internal",
        representationCount: 2,
        totalBytes: 4096,
      }),
    ).toEqual(
      expect.objectContaining({
        sourceItemId: "roadmap",
        revisionId: "revision-roadmap",
        connectionLabel: "Product files",
        captureMode: "managed_copy",
        representationCount: 2,
        totalBytes: 4096,
      }),
    );
    expect(canvasSourceDetail({ summary: "ordinary data node" })).toBeUndefined();
  });

  test("resolves presentation-scoped pinned revisions without losing the current revision", () => {
    expect(
      canvasSourceDetail({
        sourceItemId: "roadmap",
        sourceRevisionId: "revision-current",
        sourceRevisionPolicy: "pinned",
        pinnedSourceRevisionId: "revision-pinned",
        contentHash: "current-hash",
        pinnedSourceContentHash: "pinned-hash",
      }),
    ).toEqual(
      expect.objectContaining({
        revisionId: "revision-pinned",
        currentRevisionId: "revision-current",
        revisionPolicy: "pinned",
        newerRevisionAvailable: true,
        contentHash: "pinned-hash",
      }),
    );
  });
});
