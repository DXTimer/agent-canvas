import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createExternalDataActions } from "../external-data/actions";
import { createCaptureStore } from "../external-data/capture-store";
import { createContentStore } from "../external-data/content-store";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkOutputPromotion } from "./output-promotion";

const roots: string[] = [];
const AT = "2026-07-18T16:00:00.000Z";

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("promotes a real managed blob into an immutable reusable source revision", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const root = join(tmpdir(), `agent-canvas-work-promotion-${crypto.randomUUID()}`);
  roots.push(root);
  const contentStore = createContentStore({
    db,
    rootDir: root,
    locationId: "host-1",
    now: () => AT,
  });
  const externalDataActions = createExternalDataActions({
    db,
    contentStore,
    hostId: "host-1",
    now: () => AT,
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
  });
  const captureStore = createCaptureStore({ db, contentStore, now: () => AT });
  const bytes = new TextEncoder().encode('{"decision":"ship"}\n');
  const blob = await contentStore.putBytes(bytes, "application/json");
  const promote = createWorkOutputPromotion({ externalDataActions, captureStore, contentStore });

  const captured = await promote(
    {
      id: "output-1",
      runId: "run-1",
      kind: "conversation_decision",
      title: "Ship decision",
      contentRef: `agent-canvas://blobs/${blob.sha256}`,
      contentSha256: blob.sha256,
      metadata: {},
      createdAt: AT,
    },
    { sensitivity: "confidential" },
  );

  expect(captured.item).toMatchObject({
    connectionId: "agent-canvas-work-outputs",
    externalId: "output-1",
    kind: "work-conversation_decision",
    state: "ready_on_main",
  });
  expect(captured.revision).toMatchObject({
    sourceItemId: captured.item.id,
    externalRevision: blob.sha256,
    sensitivity: "confidential",
    trustLevel: "user",
  });
  expect(captured.revision.contentManifest).toEqual([
    {
      blobSha256: blob.sha256,
      role: "primary",
      mediaType: "application/json",
      fileName: "output-1.artifact",
      sizeBytes: bytes.byteLength,
    },
  ]);
  expect(await contentStore.verify(blob.sha256)).toBe(true);
});
