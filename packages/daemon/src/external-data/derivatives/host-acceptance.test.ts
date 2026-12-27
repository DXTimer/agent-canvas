import { afterEach, expect, test } from "bun:test";
import { createLoopbackDbClient } from "../../db/worker/db-client";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../../db/schema";
import { createCaptureStore } from "../capture-store";
import { createContentStore } from "../content-store";
import { coreDerivativeProcessorConfigurations } from "./configuration";
import { pdfPagePreviewProcessor, svgSafePreviewProcessor } from "./processors/sandboxed";
import { runSandboxedProcess } from "./sandbox";
import { createDerivativeService } from "./service";

const roots: string[] = [];
const configuredSvgTool = process.env.AGENT_CANVAS_DERIVATIVE_SVG_RASTERIZER;
const configuredSvgDigest = process.env.AGENT_CANVAS_DERIVATIVE_SVG_RASTERIZER_SHA256;
const configuredPdfTool = process.env.AGENT_CANVAS_DERIVATIVE_PDF_RENDERER;
const configuredPdfDigest = process.env.AGENT_CANVAS_DERIVATIVE_PDF_RENDERER_SHA256;
const hostAcceptanceEnabled =
  process.env.AGENT_CANVAS_RUN_HOST_DERIVATIVE_ACCEPTANCE === "1" && process.platform === "darwin";
const svgEnabled = hostAcceptanceEnabled && Boolean(configuredSvgTool && configuredSvgDigest);
const pdfEnabled = hostAcceptanceEnabled && Boolean(configuredPdfTool && configuredPdfDigest);

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/**
 * This deliberately does not fall back to PATH or Homebrew. It is an opt-in
 * deployment acceptance test and exercises the exact configured, digest-pinned
 * SVG processor through the real macOS sandbox.
 */
test.skipIf(!svgEnabled)(
  "configured SVG processor completes and cannot escape its output root",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-canvas-host-derivative-"));
    roots.push(root);
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    let tick = 0;
    const now = () => `2026-07-29T00:00:${String(tick++).padStart(2, "0")}.000Z`;
    const contentStore = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "host-acceptance",
      now,
    });
    db.prepare(
      "INSERT INTO data_connections (id, kind, label, connector_host_id, non_secret_config_json, credential_binding_ref, sync_policy_json, status, last_checked_at, created_at, updated_at) VALUES ('uploads', 'uploads', 'Uploads', 'host-acceptance', '{}', NULL, '{}', 'active', NULL, ?, ?)",
    ).run(now(), now());
    const capture = await createCaptureStore({ db, contentStore, now }).persist({
      connectionId: "uploads",
      externalId: "sandboxed-svg",
      kind: "file",
      title: "safe.svg",
      metadata: {},
      trustLevel: "user",
      representations: [
        {
          bytes: new TextEncoder().encode(
            '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="red"/></svg>',
          ),
          mediaType: "image/svg+xml",
          fileName: "safe.svg",
          role: "primary",
        },
      ],
    });
    const service = createDerivativeService({
      db,
      client: createLoopbackDbClient(db as never),
      contentStore,
      stagingRoot: join(root, "work"),
      processors: [svgSafePreviewProcessor],
      processorConfigurations: coreDerivativeProcessorConfigurations(process.env),
      now,
    });
    const result = await service.request({
      sourceRevisionId: capture.revision.id,
      processor: "svg-safe-preview",
      processorVersion: "1",
      durability: "cache",
      correlationId: "host-acceptance",
    });
    expect(result.derivation.state).toBe("completed");
    expect(result.resources).toHaveLength(1);
    expect(await contentStore.verify(result.resources[0]!.blobSha256)).toBe(true);

    const source = contentStore.blobPath(
      (
        db
          .prepare("SELECT blob_sha256 FROM source_revision_resources WHERE source_revision_id = ?")
          .get(capture.revision.id) as { blob_sha256: string }
      ).blob_sha256,
    );
    const outputRoot = join(root, "escape-output");
    await mkdir(outputRoot, { recursive: true, mode: 0o700 });
    await expect(
      runSandboxedProcess({
        executable: configuredSvgTool!,
        args: [source, "--output", join(root, "escaped.png")],
        inputRoots: [source],
        outputDirectory: outputRoot,
        timeoutMs: 15_000,
        maximumLogBytes: 256 * 1024,
      }),
    ).rejects.toThrow();
    expect(await Bun.file(join(root, "escaped.png")).exists()).toBe(false);
  },
);

test.skipIf(!pdfEnabled)("configured PDF renderer produces a real first-page image", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-host-pdf-"));
  roots.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let tick = 0;
  const now = () => `2026-07-29T00:01:${String(tick++).padStart(2, "0")}.000Z`;
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-acceptance",
    now,
  });
  db.prepare(
    "INSERT INTO data_connections (id, kind, label, connector_host_id, non_secret_config_json, credential_binding_ref, sync_policy_json, status, last_checked_at, created_at, updated_at) VALUES ('uploads', 'uploads', 'Uploads', 'host-acceptance', '{}', NULL, '{}', 'active', NULL, ?, ?)",
  ).run(now(), now());
  const capture = await createCaptureStore({ db, contentStore, now }).persist({
    connectionId: "uploads",
    externalId: "sandboxed-pdf",
    kind: "file",
    title: "sample.pdf",
    metadata: {},
    trustLevel: "user",
    representations: [
      {
        bytes: minimalPdf(),
        mediaType: "application/pdf",
        fileName: "sample.pdf",
        role: "primary",
      },
    ],
  });
  const service = createDerivativeService({
    db,
    client: createLoopbackDbClient(db as never),
    contentStore,
    stagingRoot: join(root, "work"),
    processors: [pdfPagePreviewProcessor],
    processorConfigurations: coreDerivativeProcessorConfigurations(process.env),
    now,
  });

  const result = await service.request({
    sourceRevisionId: capture.revision.id,
    processor: "pdf-page-preview",
    processorVersion: "1",
    durability: "cache",
    correlationId: "host-acceptance",
  });

  expect(result.derivation.state).toBe("completed");
  expect(result.resources).toHaveLength(1);
  expect(result.resources[0]).toMatchObject({
    role: "preview",
    mediaType: "image/png",
  });
  expect(await contentStore.verify(result.resources[0]!.blobSha256)).toBe(true);
});

function minimalPdf() {
  const stream = "BT /F1 18 Tf 20 50 Td (Agent Canvas) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let document = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(new TextEncoder().encode(document).byteLength);
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = new TextEncoder().encode(document).byteLength;
  document += `xref\n0 ${objects.length + 1}\n`;
  document += "0000000000 65535 f \n";
  document += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
  document += `startxref\n${xrefOffset}\n%%EOF\n`;
  return new TextEncoder().encode(document);
}
