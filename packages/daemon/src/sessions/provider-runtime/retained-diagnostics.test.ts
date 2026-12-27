import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLoopbackDbClient } from "../../db/worker/db-client";
import {
  migrateProviderDiagnostics,
  retainedProviderDiagnostics,
  withRetainedProviderDiagnostics,
} from "./retained-diagnostics";

test("provider failures survive SQLite reopen, isolate instances, and retain bounded safe metadata", async () => {
  const directory = mkdtempSync(join(tmpdir(), "canvas-diagnostics-"));
  const file = join(directory, "state.sqlite");
  let db = new Database(file);
  try {
    migrateProviderDiagnostics(db);
    const client = createLoopbackDbClient(db);
    const failure = {
      instanceId: "first",
      occurrenceId: "native-1",
      at: "2026-09-20T00:00:00Z",
      operation: "runtime" as const,
      name: "secret-bearing custom error name",
    };
    await client.call("record_provider_lifecycle_failure", failure);
    await client.call("record_provider_lifecycle_failure", failure);
    expect(retainedProviderDiagnostics(db, "first")?.lifecycleFailures).toBe(1);
    expect(retainedProviderDiagnostics(db, "second")).toBeUndefined();
    for (let index = 0; index < 30; index++) {
      await client.call("record_provider_lifecycle_failure", {
        ...failure,
        occurrenceId: `next-${index}`,
      });
    }
    db.close();
    db = new Database(file);
    const retained = retainedProviderDiagnostics(db, "first")!;
    expect(retained.lifecycleFailures).toBe(31);
    expect(retained.recentOccurrences).toHaveLength(20);
    expect(JSON.stringify(retained)).not.toContain("secret-bearing");
    const catalog = withRetainedProviderDiagnostics(
      {
        models: [],
        skills: [],
        commands: [],
        configOptions: [],
        metadata: { protocolDiagnostics: { unknownEvents: 3 } },
      },
      retained,
    );
    expect(catalog.metadata?.protocolDiagnostics).toMatchObject({
      unknownEvents: 3,
      lifecycleFailures: 31,
      lastLifecycleFailure: { operation: "runtime", name: "ProviderError" },
    });
    expect(JSON.stringify(catalog)).not.toContain("recentOccurrences");
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
