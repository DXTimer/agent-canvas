import { describe, expect, test } from "bun:test";
import type {
  DataConnectionRecord,
  SourceItemRecord,
  SourceRevisionRecord,
} from "@agent-canvas/shared";
import {
  actionableSourceCount,
  capturableSourceConnections,
  defaultSourceSensitivity,
  filterSourceItems,
  friendlyAuditAction,
  sourceRefreshRequest,
  sourceStatusInfo,
  purgeBlockedMessage,
  sensitivityLabel,
  sourceKindLabel,
  sourcesAreSettling,
  trustLabel,
} from "./source-browser-model";

const connections = [
  { id: "notion", label: "Product Notion" },
  { id: "postgres", label: "Analytics DB" },
] as DataConnectionRecord[];

const sources = [
  {
    id: "roadmap",
    connectionId: "notion",
    title: "Product roadmap",
    kind: "notion-page",
    state: "ready_on_main",
  },
  {
    id: "feedback",
    connectionId: "postgres",
    title: "Customer feedback",
    kind: "postgres-query",
    state: "stale",
  },
  {
    id: "archive",
    connectionId: "notion",
    title: "Old archive",
    kind: "notion-page",
    state: "missing",
  },
  {
    id: "deleted",
    connectionId: "notion",
    title: "Deleted notes",
    kind: "file",
    state: "deleted",
  },
] as SourceItemRecord[];

describe("source browser model", () => {
  test("filters the global library by connection, status, and provider label", () => {
    expect(
      filterSourceItems(sources, connections, {
        query: "analytics",
        connectionId: "",
        status: "all",
      }).map((source) => source.id),
    ).toEqual(["feedback"]);
    expect(
      filterSourceItems(sources, connections, {
        query: "",
        connectionId: "notion",
        status: "all",
      }).map((source) => source.id),
    ).toEqual(["roadmap", "archive"]);
    expect(
      filterSourceItems(sources, connections, {
        query: "",
        connectionId: "",
        status: "attention",
      }).map((source) => source.id),
    ).toEqual(["feedback"]);
    expect(
      filterSourceItems(sources, connections, {
        query: "",
        connectionId: "",
        status: "all",
      }).map((source) => source.id),
    ).toEqual(["roadmap", "feedback", "archive"]);
    expect(
      filterSourceItems(sources, connections, {
        query: "",
        connectionId: "",
        status: "trash",
      }).map((source) => source.id),
    ).toEqual(["deleted"]);
  });

  test("humanizes source state and counts attention", () => {
    expect(sourceStatusInfo("ready_on_host")).toMatchObject({
      label: "Ready on host",
      tone: "positive",
    });
    expect(sourceStatusInfo("blocked")).toMatchObject({ label: "Needs attention", tone: "danger" });
    expect(actionableSourceCount(sources)).toBe(1);
  });

  test("keeps reserved and explicitly hidden connections out of capture choices", () => {
    expect(
      capturableSourceConnections([
        ...connections,
        {
          id: "uploads",
          kind: "uploads",
          config: { systemOwned: true, hidden: true },
        } as unknown as DataConnectionRecord,
        {
          id: "hidden",
          kind: "notion",
          config: { hidden: true },
        } as unknown as DataConnectionRecord,
      ]).map((connection) => connection.id),
    ).toEqual(["notion", "postgres"]);
  });

  test("humanizes known and unknown audit actions", () => {
    expect(friendlyAuditAction("source.refresh")).toBe("Refreshed a source");
    expect(friendlyAuditAction("provider.capture.completed")).toBe("Provider capture completed");
  });

  test("keeps provider capture sensitivity defaults", () => {
    expect(defaultSourceSensitivity("local-files")).toBe("internal");
    expect(defaultSourceSensitivity("notion")).toBe("internal");
    expect(defaultSourceSensitivity("postgresql")).toBe("confidential");
    expect(defaultSourceSensitivity("posthog")).toBe("confidential");
    expect(defaultSourceSensitivity("better-stack")).toBe("confidential");
  });

  test("preserves revision policy for directly refreshable sources", () => {
    const source = {
      id: "roadmap",
      kind: "notion-page",
      currentRevisionId: "revision-1",
    } as SourceItemRecord;
    const revision = {
      id: "revision-1",
      sourceItemId: "roadmap",
      sensitivity: "restricted",
      trustLevel: "untrusted_external",
      metadata: { attachmentsRequested: true },
      contentManifest: [],
      contentHash: "hash",
      capturedAt: "2026-07-19T00:00:00.000Z",
    } as SourceRevisionRecord;

    expect(sourceRefreshRequest(source, revision)).toEqual({
      sensitivity: "restricted",
      includeAttachments: true,
    });

    expect(
      sourceRefreshRequest(
        { ...source, kind: "directory" },
        {
          ...revision,
          metadata: { captureMode: "reference_only", ignore: [".git", "dist"] },
        },
      ),
    ).toEqual({
      sensitivity: "restricted",
      mode: "reference_only",
      ignore: [".git", "dist"],
    });
  });

  test("does not offer empty-request refresh for query or mismatched revisions", () => {
    const querySource = {
      id: "query",
      kind: "postgresql-query-snapshot",
      currentRevisionId: "revision-1",
    } as SourceItemRecord;
    const revision = {
      id: "revision-1",
      sourceItemId: "query",
      sensitivity: "confidential",
      trustLevel: "trusted_source",
      metadata: {},
      contentManifest: [],
      contentHash: "hash",
      capturedAt: "2026-07-19T00:00:00.000Z",
    } as SourceRevisionRecord;

    expect(sourceRefreshRequest(querySource, revision)).toBeUndefined();
    expect(
      sourceRefreshRequest(
        { ...querySource, kind: "file" },
        { ...revision, sourceItemId: "another-source" },
      ),
    ).toBeUndefined();
  });
});

describe("plain-language source labels", () => {
  test("kinds read as words, including ones this list doesn't know", () => {
    expect(sourceKindLabel("notion-page")).toBe("Notion page");
    expect(sourceKindLabel("postgresql-query-snapshot")).toBe("Database query");
    expect(sourceKindLabel("acme_ticket-snapshot")).toBe("Acme ticket");
  });

  test("trust and sensitivity never show enum tokens", () => {
    expect(trustLabel("untrusted_external")).toBe("Outside content");
    expect(sensitivityLabel("confidential")).toBe("Confidential");
  });

  test("a blocked delete explains itself without record ids", () => {
    const message = purgeBlockedMessage({
      blockers: [
        { kind: "graph_object", id: "obj-1" },
        { kind: "graph_object", id: "obj-2" },
        { kind: "derivation", id: "drv-1" },
      ],
    });
    expect(message).toContain("It's still on 2 canvas items.");
    expect(message).toContain("A preview of it is still being made.");
    expect(message).not.toContain("obj-1");
  });

  test("the list polls only while something is capturing", () => {
    expect(sourcesAreSettling([{ state: "ready_on_main" }] as never)).toBe(false);
    expect(sourcesAreSettling([{ state: "capturing" }] as never)).toBe(true);
  });
});
