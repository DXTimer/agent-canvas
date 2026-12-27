import { afterEach, expect, test } from "bun:test";
import { createLoopbackDbClient } from "../../db/worker/db-client";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../../db/schema";
import { createCaptureStore } from "../capture-store";
import { createContentStore } from "../content-store";
import { coreDerivativeProcessorConfigurations } from "./configuration";
import { createDerivativeService } from "./service";
import type { DerivativeProcessor } from "./types";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(
  processor: DerivativeProcessor,
  durability: "durable" | "cache" = "cache",
  processorConfigurations: Record<string, Record<string, unknown>> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-derivative-"));
  roots.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let tick = 0;
  const now = () => `2026-07-29T00:00:${String(tick++).padStart(2, "0")}.000Z`;
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "main-host",
    now,
  });
  db.prepare(
    `
      INSERT INTO data_connections (
        id, kind, label, connector_host_id, non_secret_config_json,
        credential_binding_ref, sync_policy_json, status, last_checked_at,
        created_at, updated_at
      ) VALUES ('uploads', 'uploads', 'Uploads', 'main-host', '{}', NULL, '{}',
        'active', NULL, ?, ?)
    `,
  ).run(now(), now());
  const capture = await createCaptureStore({ db, contentStore, now }).persist({
    connectionId: "uploads",
    externalId: "upload-1",
    kind: "file",
    title: "hello.txt",
    metadata: {},
    representations: [
      {
        bytes: new TextEncoder().encode("hello"),
        mediaType: "text/plain",
        fileName: "hello.txt",
        role: "primary",
      },
    ],
    trustLevel: "user",
  });
  const service = createDerivativeService({
    db,
    client: createLoopbackDbClient(db as never),
    contentStore,
    stagingRoot: join(root, "derivatives"),
    processors: [processor],
    processorConfigurations,
    now,
  });
  const request = () =>
    service.request({
      sourceRevisionId: capture.revision.id,
      processor: processor.id,
      processorVersion: processor.version,
      configuration: { width: 320, nested: { mode: "safe" } },
      durability,
      correlationId: "correlation-1",
    });
  return { root, db, contentStore, capture, service, request };
}

test("persists deterministic lineage and reuses verified derivative outputs", async () => {
  let calls = 0;
  const processor: DerivativeProcessor = {
    id: "text-preview",
    version: "1.0.0",
    isolation: "in_process_safe",
    async process() {
      calls += 1;
      return [
        {
          role: "preview",
          mediaType: "text/plain",
          fileName: "preview.txt",
          bytes: new TextEncoder().encode("preview"),
        },
      ];
    },
  };
  const { db, capture, request } = await fixture(processor);

  const first = await request();
  const second = await request();

  expect(first.outcome).toBe("created");
  expect(first.derivation.state).toBe("completed");
  expect(first.resources).toHaveLength(1);
  expect(second.outcome).toBe("reused");
  expect(second.derivation.id).toBe(first.derivation.id);
  expect(calls).toBe(1);
  expect(
    db
      .prepare(
        "SELECT count(*) AS count FROM source_revision_resources WHERE source_revision_id = ?",
      )
      .get(capture.revision.id),
  ).toEqual({ count: 1 });
  expect(
    db
      .prepare(
        "SELECT count(*) AS count FROM source_derived_resources WHERE source_derivation_id = ?",
      )
      .get(first.derivation.id),
  ).toEqual({ count: 1 });
  expect(
    db
      .prepare(
        `
          SELECT blob.storage_class, replica.evictable
          FROM content_blobs blob
          JOIN content_replicas replica ON replica.blob_sha256 = blob.sha256
          WHERE blob.sha256 = ?
        `,
      )
      .get(first.resources[0]!.blobSha256),
  ).toEqual({ storage_class: "cache", evictable: 1 });
  expect(db.prepare("SELECT count(*) AS count FROM content_holds").get()).toEqual({ count: 0 });
});

test("keeps packaged tool configuration deployment-owned", async () => {
  let seenConfiguration: Record<string, unknown> | undefined;
  const processor: DerivativeProcessor = {
    id: "configured-preview",
    version: "1",
    isolation: "in_process_safe",
    async process(input) {
      seenConfiguration = input.configuration;
      return [
        {
          role: "preview",
          mediaType: "text/plain",
          fileName: "preview.txt",
          bytes: new TextEncoder().encode("configured"),
        },
      ];
    },
  };
  const deploymentTools = { rasterizer: "/approved/magick" };
  const state = await fixture(processor, "cache", {
    "configured-preview@1": { tools: deploymentTools, deploymentRevision: "bundle-7" },
  });

  await state.request();

  expect(seenConfiguration).toMatchObject({
    width: 320,
    tools: deploymentTools,
    deploymentRevision: "bundle-7",
  });
  await expect(
    state.service.request({
      sourceRevisionId: state.capture.revision.id,
      processor: processor.id,
      processorVersion: processor.version,
      configuration: { tools: { rasterizer: "/tmp/magick" } },
      durability: "cache",
    }),
  ).rejects.toThrow("deployment-managed");
  await expect(
    state.service.request({
      sourceRevisionId: state.capture.revision.id,
      processor: processor.id,
      processorVersion: processor.version,
      configuration: { toolDigests: { rasterizer: "a".repeat(64) } },
      durability: "cache",
    }),
  ).rejects.toThrow("deployment-managed");
});

test("loads only explicit packaged processor paths and pinned digests", () => {
  const digest = "a".repeat(64);
  const configuration = coreDerivativeProcessorConfigurations({
    AGENT_CANVAS_DERIVATIVE_PDF_TEXT: "/opt/agent-canvas/bin/pdftotext",
    AGENT_CANVAS_DERIVATIVE_PDF_TEXT_SHA256: digest,
  });

  expect(configuration["pdf-safe-preview@1"]).toEqual({
    tools: { pdfText: "/opt/agent-canvas/bin/pdftotext" },
    toolDigests: { pdfText: digest },
  });
  expect(configuration["archive-inventory@1"]).toEqual({});
  expect(configuration["media-poster@1"]).toEqual({});
  expect(() =>
    coreDerivativeProcessorConfigurations({
      AGENT_CANVAS_DERIVATIVE_PDF_TEXT_SHA256: "not-a-digest",
    }),
  ).toThrow("Invalid packaged derivative tool digest");
});

test("regenerates a missing cache output but quarantines a missing durable output", async () => {
  let calls = 0;
  const processor: DerivativeProcessor = {
    id: "cache-preview",
    version: "1",
    isolation: "in_process_safe",
    async process() {
      calls += 1;
      return [
        {
          role: "preview",
          mediaType: "text/plain",
          fileName: "preview.txt",
          bytes: new TextEncoder().encode("cache preview"),
        },
      ];
    },
  };
  const cacheFixture = await fixture(processor, "cache");
  const first = await cacheFixture.request();
  await rm(cacheFixture.contentStore.blobPath(first.resources[0]!.blobSha256));

  const regenerated = await cacheFixture.request();

  expect(regenerated.outcome).toBe("regenerated");
  expect(regenerated.resources[0]?.blobSha256).toBe(first.resources[0]?.blobSha256);
  expect(calls).toBe(2);

  const durableProcessor = { ...processor, id: "durable-preview" };
  const durableFixture = await fixture(durableProcessor, "durable");
  const durable = await durableFixture.request();
  expect(
    durableFixture.db
      .prepare("SELECT storage_class FROM content_blobs WHERE sha256 = ?")
      .get(durable.resources[0]!.blobSha256),
  ).toEqual({ storage_class: "managed" });
  await rm(durableFixture.contentStore.blobPath(durable.resources[0]!.blobSha256));

  await expect(durableFixture.request()).rejects.toThrow("durable derivative output");
  expect(durableFixture.service.get(durable.derivation.id)?.state).toBe("quarantined");
});

test("fails a processor without changing the ready original", async () => {
  const processor: DerivativeProcessor = {
    id: "broken-preview",
    version: "1",
    isolation: "in_process_safe",
    async process() {
      throw new Error("parser crashed at /private/secret");
    },
  };
  const { db, capture, service, request } = await fixture(processor);

  await expect(request()).rejects.toThrow("parser crashed");

  const derivation = (
    db
      .prepare("SELECT id FROM source_derivations WHERE source_revision_id = ?")
      .get(capture.revision.id) as { id: string }
  ).id;
  expect(service.get(derivation)?.state).toBe("failed");
  expect(db.prepare("SELECT state FROM source_items WHERE id = ?").get(capture.item.id)).toEqual({
    state: "ready_on_main",
  });
  expect(db.prepare("SELECT count(*) AS count FROM content_holds").get()).toEqual({ count: 0 });
});

test("quarantines output path escapes", async () => {
  const processor: DerivativeProcessor = {
    id: "escape-preview",
    version: "1",
    isolation: "in_process_safe",
    async process(input) {
      const escaped = join(input.outputDirectory, "..", "escaped.txt");
      await writeFile(escaped, "escaped");
      return [
        {
          role: "preview",
          mediaType: "text/plain",
          fileName: "escaped.txt",
          path: escaped,
        },
      ];
    },
  };
  const { db, service, request } = await fixture(processor);

  await expect(request()).rejects.toThrow("escaped its private directory");

  const derivation = db.prepare("SELECT id FROM source_derivations LIMIT 1").get() as {
    id: string;
  };
  expect(service.get(derivation.id)?.state).toBe("quarantined");
});

test("requires complex processors to cross the OS sandbox boundary", async () => {
  const processor: DerivativeProcessor = {
    id: "unsafe-complex-preview",
    version: "1",
    isolation: "bounded_process",
    async process() {
      return [
        {
          role: "preview",
          mediaType: "text/plain",
          fileName: "unsafe.txt",
          bytes: new TextEncoder().encode("not actually sandboxed"),
        },
      ];
    },
  };
  const { db, service, request } = await fixture(processor);

  await expect(request()).rejects.toThrow("required OS sandbox");

  const derivation = db.prepare("SELECT id FROM source_derivations LIMIT 1").get() as {
    id: string;
  };
  expect(service.get(derivation.id)?.state).toBe("quarantined");
});

test("rejects bounded-process executables that are not deployment-managed", async () => {
  const processor: DerivativeProcessor = {
    id: "unapproved-tool-preview",
    version: "1",
    isolation: "bounded_process",
    async process(input) {
      await input.runSandboxedProcess({
        executable: process.execPath,
        args: ["--version"],
      });
      return [];
    },
  };
  const { service, request, db } = await fixture(processor);

  await expect(request()).rejects.toThrow("not deployment-managed");
  const derivation = db.prepare("SELECT id FROM source_derivations LIMIT 1").get() as {
    id: string;
  };
  expect(service.get(derivation.id)).toMatchObject({
    state: "quarantined",
    errorCode: "tool_not_approved",
  });
});

test("verifies every allowlisted helper against its deployment digest", async () => {
  const immutableMain = await realpath("/usr/bin/true");
  const immutableHelper = await realpath("/bin/sh");
  const mainDigest = await sha256File(immutableMain);
  const processor: DerivativeProcessor = {
    id: "helper-digest-preview",
    version: "1",
    isolation: "bounded_process",
    async process(input) {
      await input.runSandboxedProcess({
        executable: immutableMain,
        allowedExecutables: [immutableHelper],
        args: ["--version"],
      });
      return [];
    },
  };
  const { service, request, db } = await fixture(processor, "cache", {
    "helper-digest-preview@1": {
      tools: { main: immutableMain, helper: immutableHelper },
      toolDigests: { main: mainDigest, helper: "0".repeat(64) },
    },
  });

  await expect(request()).rejects.toThrow("does not match its pinned SHA-256 digest");
  const derivation = db.prepare("SELECT id FROM source_derivations LIMIT 1").get() as {
    id: string;
  };
  expect(service.get(derivation.id)).toMatchObject({
    state: "quarantined",
    errorCode: "tool_digest_mismatch",
  });
});

test("rejects digest-matching derivative tools that remain mutable by the daemon user", async () => {
  const processor: DerivativeProcessor = {
    id: "mutable-tool-preview",
    version: "1",
    isolation: "bounded_process",
    async process(input) {
      const executable = (input.configuration.tools as { main: string }).main;
      await input.runSandboxedProcess({ executable, args: ["--version"] });
      return [];
    },
  };
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-mutable-tool-"));
  roots.push(root);
  const executable = join(root, "mutable-tool");
  await writeFile(executable, "#!/bin/sh\nexit 0\n");
  await chmod(executable, 0o755);
  const digest = await sha256File(executable);
  const { service, request, db } = await fixture(processor, "cache", {
    "mutable-tool-preview@1": {
      tools: { main: executable },
      toolDigests: { main: digest },
    },
  });

  await expect(request()).rejects.toThrow("root-owned");
  const derivation = db.prepare("SELECT id FROM source_derivations LIMIT 1").get() as {
    id: string;
  };
  expect(service.get(derivation.id)).toMatchObject({
    state: "quarantined",
    errorCode: "tool_not_immutable",
  });
});

test("rejects a derivative output that is a symlink", async () => {
  const processor: DerivativeProcessor = {
    id: "symlink-preview",
    version: "1",
    isolation: "in_process_safe",
    async process(input) {
      const outside = join(input.outputDirectory, "..", "outside.txt");
      const output = join(input.outputDirectory, "preview.txt");
      await writeFile(outside, "outside");
      await symlink(outside, output);
      return [
        {
          role: "preview",
          mediaType: "text/plain",
          fileName: "preview.txt",
          path: output,
        },
      ];
    },
  };
  const { service, request, db } = await fixture(processor);

  await expect(request()).rejects.toThrow("regular non-symlink file");
  const derivation = db.prepare("SELECT id FROM source_derivations LIMIT 1").get() as {
    id: string;
  };
  expect(service.get(derivation.id)).toMatchObject({
    state: "quarantined",
    errorCode: "invalid_output_file",
  });
});

test("requeues interrupted derivations during startup recovery", async () => {
  const processor: DerivativeProcessor = {
    id: "recovery-preview",
    version: "1",
    isolation: "in_process_safe",
    async process() {
      return [];
    },
  };
  const { db, service } = await fixture(processor);
  db.prepare(
    `
      INSERT INTO source_derivations (
        id, source_revision_id, processor, processor_version, configuration_hash,
        input_manifest_hash, state, durability, started_at, finished_at,
        error_code, created_at, updated_at
      ) VALUES ('interrupted', 'revision', 'recovery-preview', '1', 'config',
        'manifest', 'running', 'cache', '2026-07-29T00:00:00.000Z', NULL, NULL,
        '2026-07-29T00:00:00.000Z', '2026-07-29T00:00:00.000Z')
    `,
  ).run();

  expect(service.recoverInterrupted()).toBe(1);
  expect(service.get("interrupted")).toMatchObject({
    state: "queued",
    errorCode: "interrupted",
  });
});

async function sha256File(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

test("quarantines a rerun that produces different bytes under the same output id", async () => {
  // The determinism check lives inside the completion operation now, and it
  // reports a conflict as a value rather than throwing across the worker
  // boundary. This is the path that proves the value is read: nothing else
  // exercises it, and a rerun that silently overwrote a deterministic output
  // would look exactly like success.
  let calls = 0;
  const processor: DerivativeProcessor = {
    id: "drifting-preview",
    version: "1",
    isolation: "in_process_safe",
    async process() {
      calls += 1;
      return [
        {
          role: "preview",
          mediaType: "text/plain",
          fileName: "preview.txt",
          bytes: new TextEncoder().encode(`preview ${calls}`),
        },
      ];
    },
  };
  const { db, contentStore, service, request } = await fixture(processor, "cache");
  const first = await request();
  // Forces the rerun: without the bytes on disk the cached result cannot be
  // reused, so the processor runs again and returns something different.
  await rm(contentStore.blobPath(first.resources[0]!.blobSha256));

  await expect(request()).rejects.toThrow("conflicting output");
  expect(calls).toBe(2);
  expect(service.get(first.derivation.id)?.state).toBe("quarantined");
  expect(service.get(first.derivation.id)?.errorCode).toBe("nondeterministic_output");
  // The rolled-back transaction left the original lineage row untouched.
  expect(
    db
      .prepare("SELECT blob_sha256 FROM source_derived_resources WHERE source_derivation_id = ?")
      .all(first.derivation.id),
  ).toEqual([{ blob_sha256: first.resources[0]!.blobSha256 }]);
});
