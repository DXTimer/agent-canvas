import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeDaemonDatabase } from "../db/schema";
import { createContentStore } from "../external-data/content-store";
import { createWorkflowScriptRuntime } from "./script-runtime";
import { createWorkflowPrimitiveAuthoringAccess } from "./primitive-authoring-access";

test("scoped authors can read exact managed script bytes in bounded chunks but cannot inspect unrelated fixtures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "authoring-script-read-"));
  const db = new Database(":memory:");
  try {
    initializeDaemonDatabase(db);
    const scripts = createWorkflowScriptRuntime({
      db,
      dataDir: directory,
      blobs: createContentStore({
        db,
        rootDir: join(directory, "content"),
        locationId: "test",
        now: () => new Date().toISOString(),
      }),
    });
    const source = "// immutable source with unicode λ and 👋\n".repeat(400);
    const own = await scripts.publish("proposal:script", source);
    const inherited = await scripts.publish("saved-draft:script", source);
    const unrelated = await scripts.publish("prior-acceptance:fixture", "private fixture");
    const access = createWorkflowPrimitiveAuthoringAccess(scripts, {
      handlers: () => [],
      versions: () => [],
      connections: () => [],
      readableScripts: () => [inherited],
      runChecks: async () => ({}),
      cancelCheck: () => ({}),
      retryCheck: async () => ({}),
      copyHandler: () => ({}),
    });
    let request: Record<string, unknown> | undefined = { reference: own };
    let restored = "";
    while (request) {
      const chunk = (await access("proposal", "script.read", request)) as {
        source: string;
        next?: { request: Record<string, unknown> };
      };
      expect(JSON.stringify(chunk).length).toBeLessThan(12000);
      restored += chunk.source;
      request = chunk.next?.request;
    }
    expect(restored).toBe(source);
    expect(await access("proposal", "script.read", { reference: inherited })).toHaveProperty(
      "reference.digest",
      inherited.digest,
    );
    await expect(access("proposal", "script.read", { reference: unrelated })).rejects.toThrow(
      "outside the authoring scope",
    );
    await expect(access("another-proposal", "script.read", { reference: own })).rejects.toThrow(
      "outside the authoring scope",
    );
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
