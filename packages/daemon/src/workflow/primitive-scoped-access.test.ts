import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeDaemonDatabase } from "../db/schema";
import { createContentStore } from "../external-data/content-store";
import { createWorkflowPrimitivesStore } from "./primitives-store";
import { createWorkflowScriptRuntime } from "./script-runtime";
import { createWorkflowPrimitiveScopedAccess } from "./primitive-scoped-access";

test("execution journal reads are explicit and cannot replace an approved state revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "workflow-journal-scope-"));
  const db = new Database(":memory:");
  try {
    initializeDaemonDatabase(db);
    const now = () => new Date().toISOString();
    const blobs = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "test",
      now,
    });
    const scripts = createWorkflowScriptRuntime({ db, blobs, dataDir: root, now });
    const store = createWorkflowPrimitivesStore({ db, now });
    store.install(
      "owner",
      1,
      {
        state: ["plan", "journal"].map((namespace) => ({
          scope: "workflow" as const,
          namespace,
          schema: { type: "string" },
        })),
        events: [],
        schedules: [],
        admission: { kind: "start_or_signal", maxPendingEvents: 10 },
      },
      true,
    );
    const plan = {
      workflowId: "owner",
      scope: "workflow" as const,
      namespace: "plan",
      key: "current",
    };
    const journal = { ...plan, namespace: "journal" };
    const actor = { kind: "human" as const, id: "test" };
    for (const revision of [0, 1])
      store.commit(
        {
          workflowId: "owner",
          idempotencyKey: String(revision),
          writes: [plan, journal].map((address) => ({
            address,
            expectedRevision: revision,
            value: `revision-${revision + 1}`,
          })),
          emit: [],
        },
        actor,
      );
    const access = createWorkflowPrimitiveScopedAccess({ store, scripts, blobs });
    const scope = () => ({
      workflowId: "owner",
      workflowVersion: 1,
      runId: "run",
      executionId: "execution",
      attemptFence: "fence",
      actor,
      snapshot: {
        inputs: {},
        artifacts: [],
        states: [{ address: plan, revision: 1 }],
        throughSequence: 0,
      },
    });
    expect(await access(scope, "state.read", { address: plan })).toMatchObject({ revision: 1 });
    await expect(access(scope, "state.read", { address: journal })).rejects.toThrow(
      "approved execution snapshot",
    );
    expect(await access(scope, "state.read", { address: journal, view: "current" })).toMatchObject({
      revision: 2,
    });
    await expect(access(scope, "state.read", { address: plan, view: "current" })).rejects.toThrow(
      "frozen revision",
    );
    await expect(
      access(scope, "state.read", {
        address: { ...journal, workflowId: "other" },
        view: "current",
      }),
    ).rejects.toThrow("outside");
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
