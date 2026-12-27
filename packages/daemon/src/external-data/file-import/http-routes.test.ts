import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { IMAGE_EDIT_DOCUMENT_MEDIA_TYPE } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../../db/schema";
import { clearSignedRequestNoncesForTest } from "../../auth/signed-mutations";
import { requestSignaturePayload, signPayload } from "../../auth/signing";
import { createDaemonHttpServer } from "../../http-server";
import { sendJson } from "../../http";
import { createContentStore } from "../content-store";
import { handleFileImportHttpRoute } from "./http-routes";
import { createFileImportService } from "./service";

const temporaryDirectories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  clearSignedRequestNoncesForTest();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("file import HTTP protocol", () => {
  test("streams raw binary content through create, range PUT, finalize, and GET", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-canvas-file-import-http-"));
    temporaryDirectories.push(root);
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const contentStore = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "main-test",
      now: () => "2026-07-29T12:00:00.000Z",
    });
    const fileImports = createFileImportService({
      db,
      contentStore,
      stagingRoot: join(root, "staging"),
      hostId: "main-test",
      now: () => "2026-07-29T12:00:00.000Z",
      assertLocalWritable: () => undefined,
      limits: { minFreeBytes: 0 },
    });
    await fileImports.initialize();
    const server = createServer(async (request, response) => {
      try {
        const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
        if (
          await handleFileImportHttpRoute({
            request,
            response,
            url,
            fileImports,
            allowedOrigins: ["http://allowed.test"],
          })
        )
          return;
        sendJson(response, { error: "not found" }, 404);
      } catch (error) {
        const status =
          typeof error === "object" && error && "status" in error ? Number(error.status) : 500;
        sendJson(
          response,
          { error: error instanceof Error ? error.message : String(error) },
          status,
        );
      }
    });
    const baseUrl = await listen(server);
    const bytes = Uint8Array.from([0, 255, 1, 2, 3, 128, 64]);
    const denied = await fetch(`${baseUrl}/api/file-imports`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://drive-by.example",
      },
      body: JSON.stringify({
        idempotencyKey: "hostile",
        acquisitionChannel: "picker",
        files: [{ fileName: "fill.bin", sizeBytes: 1 }],
      }),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "File import origin is not allowed." });
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM file_imports").get() as { count: number }).count,
    ).toBe(0);

    const createResponse = await fetch(`${baseUrl}/api/file-imports`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-canvas-actor-id": "browser-test" },
      body: JSON.stringify({
        idempotencyKey: "http-binary",
        acquisitionChannel: "picker",
        files: [
          {
            fileName: "binary.dat",
            sizeBytes: bytes.byteLength,
            declaredMediaType: "application/octet-stream",
          },
        ],
      }),
    });
    expect(createResponse.status).toBe(201);
    const created = (await createResponse.json()) as {
      fileImport: { id: string; parts: Array<{ id: string }> };
      uploads: Array<{ capability: string }>;
    };
    const importId = created.fileImport.id;
    const fileId = created.fileImport.parts[0].id;
    const listResponse = await fetch(`${baseUrl}/api/file-imports`, {
      headers: { "x-agent-canvas-actor-id": "browser-test" },
    });
    expect(listResponse.status).toBe(200);
    expect(await listResponse.json()).toMatchObject([{ id: importId, state: "created" }]);
    const uploadResponse = await fetch(
      `${baseUrl}/api/file-imports/${importId}/files/${fileId}/content`,
      {
        method: "PUT",
        headers: {
          "content-range": `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}`,
          "x-agent-canvas-upload-capability": created.uploads[0].capability,
          "x-agent-canvas-actor-id": "browser-test",
        },
        body: bytes,
      },
    );
    expect(uploadResponse.status).toBe(200);
    expect(await uploadResponse.json()).toMatchObject({
      complete: true,
      receivedBytes: bytes.length,
    });

    const finalizeResponse = await fetch(`${baseUrl}/api/file-imports/${importId}/finalize`, {
      method: "POST",
      headers: { "x-agent-canvas-actor-id": "browser-test" },
    });
    expect(finalizeResponse.status).toBe(200);
    const finalized = (await finalizeResponse.json()) as {
      fileImport: { state: string; sourceReady: boolean };
      outcomes: Array<{ blobSha256: string }>;
    };
    expect(finalized.fileImport).toMatchObject({ state: "completed", sourceReady: true });
    expect(finalized.outcomes[0].blobSha256).toBe(sha256(bytes));
    expect(await readFile(contentStore.blobPath(finalized.outcomes[0].blobSha256))).toEqual(
      Buffer.from(bytes),
    );

    const getResponse = await fetch(`${baseUrl}/api/file-imports/${importId}`, {
      headers: { "x-agent-canvas-actor-id": "browser-test" },
    });
    expect(getResponse.status).toBe(200);
    expect(await getResponse.json()).toMatchObject({ state: "completed", sourceReady: true });
  });

  test("stages, finalizes, and rehydrates a private saved image edit over HTTP", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-canvas-image-edit-http-"));
    temporaryDirectories.push(root);
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const contentStore = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "main-test",
      now: () => "2026-08-01T12:00:00.000Z",
    });
    const fileImports = createFileImportService({
      db,
      contentStore,
      stagingRoot: join(root, "staging"),
      hostId: "main-test",
      now: () => "2026-08-01T12:00:00.000Z",
      assertLocalWritable: () => undefined,
      limits: { minFreeBytes: 0 },
    });
    await fileImports.initialize();
    const server = createServer(async (request, response) => {
      try {
        const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
        if (
          await handleFileImportHttpRoute({
            request,
            response,
            url,
            fileImports,
            allowedOrigins: ["http://allowed.test"],
          })
        )
          return;
        sendJson(response, { error: "not found" }, 404);
      } catch (error) {
        const status =
          typeof error === "object" && error && "status" in error ? Number(error.status) : 500;
        sendJson(
          response,
          { error: error instanceof Error ? error.message : String(error) },
          status,
        );
      }
    });
    const baseUrl = await listen(server);
    const basePng = pngHeader(8, 6);
    const baseCreate = await fetch(`${baseUrl}/api/file-imports`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-canvas-actor-id": "editor" },
      body: JSON.stringify({
        idempotencyKey: "base-image",
        acquisitionChannel: "picker",
        distinctSource: true,
        files: [
          { fileName: "photo.png", sizeBytes: basePng.length, declaredMediaType: "image/png" },
        ],
      }),
    });
    const baseStaged = (await baseCreate.json()) as {
      fileImport: { id: string; parts: Array<{ id: string }> };
      uploads: Array<{ capability: string }>;
    };
    await putAll(
      baseUrl,
      baseStaged.fileImport.id,
      baseStaged.fileImport.parts[0]!.id,
      baseStaged.uploads[0]!.capability,
      basePng,
    );
    const baseFinalized = (await (
      await fetch(`${baseUrl}/api/file-imports/${baseStaged.fileImport.id}/finalize`, {
        method: "POST",
        headers: { "x-agent-canvas-actor-id": "editor" },
      })
    ).json()) as { outcomes: Array<{ sourceItemId: string; sourceRevisionId: string }> };
    const base = baseFinalized.outcomes[0]!;
    const baseResource = db
      .prepare("SELECT id FROM source_revision_resources WHERE source_revision_id = ?")
      .get(base.sourceRevisionId) as { id: string };
    const genericBypass = await fetch(`${baseUrl}/api/file-imports`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-canvas-actor-id": "editor" },
      body: JSON.stringify({
        idempotencyKey: "generic-image-edit-bypass",
        acquisitionChannel: "agent",
        targetSourceItemId: base.sourceItemId,
        files: [
          { fileName: "flattened.png", sizeBytes: 1, declaredMediaType: "image/png" },
          {
            fileName: "edit.json",
            sizeBytes: 16 * 1024 * 1024 + 1,
            declaredMediaType: IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
          },
        ],
        imageEdit: {
          expectedParentRevisionId: base.sourceRevisionId,
          documentBaseRevisionId: base.sourceRevisionId,
          basePrimaryResourceId: baseResource.id,
          saveMode: "update_source",
        },
      }),
    });
    expect(genericBypass.status).toBe(400);
    expect(await genericBypass.json()).toEqual({
      error: "Saved image edits must use the dedicated image-edit protocol.",
    });
    expect(
      (db.prepare("SELECT count(*) AS count FROM file_imports").get() as { count: number }).count,
    ).toBe(1);
    const rendered = pngHeader(5, 4);
    const document = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        editorVersion: "http-editor/1",
        base: {
          sourceRevisionId: base.sourceRevisionId,
          resourceId: baseResource.id,
          transform: {
            x: 0,
            y: 0,
            width: 5,
            height: 4,
            rotation: 0,
            flipX: false,
            flipY: false,
            crop: { left: 0, top: 0, right: 3, bottom: 2 },
          },
        },
        canvas: { width: 5, height: 4 },
        shapes: [],
      }),
    );
    const createResponse = await fetch(`${baseUrl}/api/image-edits`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-canvas-actor-id": "editor" },
      body: JSON.stringify({
        idempotencyKey: "http-edit",
        sourceItemId: base.sourceItemId,
        expectedParentRevisionId: base.sourceRevisionId,
        documentBaseRevisionId: base.sourceRevisionId,
        basePrimaryResourceId: baseResource.id,
        rendered: { fileName: "photo.png", mediaType: "image/png", sizeBytes: rendered.length },
        editDocument: {
          fileName: "photo.edit.json",
          mediaType: IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
          sizeBytes: document.length,
        },
      }),
    });
    expect(createResponse.status).toBe(201);
    const staged = (await createResponse.json()) as {
      imageEditId: string;
      fileImport: { parts: Array<{ id: string; ordinal: number }> };
      uploads: Array<{ fileId: string; capability: string; role: string }>;
    };
    for (const part of staged.fileImport.parts) {
      const upload = staged.uploads.find((candidate) => candidate.fileId === part.id)!;
      await putAll(
        baseUrl,
        staged.imageEditId,
        part.id,
        upload.capability,
        part.ordinal === 0 ? rendered : document,
        true,
      );
    }
    const savedResponse = await fetch(`${baseUrl}/api/image-edits/${staged.imageEditId}/finalize`, {
      method: "POST",
      headers: { "x-agent-canvas-actor-id": "editor" },
    });
    expect(savedResponse.status).toBe(200);
    const saved = (await savedResponse.json()) as {
      imageEdit: { sourceRevisionId: string; editDocumentBlobSha256: string };
      content: { resources: Array<{ blobSha256: string }> };
      outcome: { objectId: string };
    };
    expect(saved.outcome.objectId).toBeTruthy();
    expect(saved.content.resources).toHaveLength(1);
    expect(saved.content.resources[0]?.blobSha256).not.toBe(saved.imageEdit.editDocumentBlobSha256);
    const metadata = await fetch(
      `${baseUrl}/api/source-revisions/${saved.imageEdit.sourceRevisionId}/image-edit`,
    );
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({ imageEdit: { editorVersion: "http-editor/1" } });
    const content = await fetch(
      `${baseUrl}/api/source-revisions/${saved.imageEdit.sourceRevisionId}/image-edit/document`,
    );
    expect(content.headers.get("content-type")).toBe(IMAGE_EDIT_DOCUMENT_MEDIA_TYPE);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(document);
  });

  test("daemon HTTP rejects signed or non-control binary uploads before JSON mutation verification", async () => {
    const server = createDaemonHttpServer({
      bindHost: "127.0.0.1",
      port: 0,
      externalData: { allowedOrigins: ["http://allowed.test"] },
    } as never);
    const baseUrl = await listen(server);
    const response = await fetch(`${baseUrl}/api/file-imports/import/files/file/content`, {
      method: "PUT",
      headers: {
        "content-range": "bytes 0-2/3",
        "x-agent-canvas-host-id": "remote-host",
      },
      body: Uint8Array.from([0, 255, 1]),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "Binary file upload is restricted to loopback control.",
    });
  });

  test("daemon HTTP rejects a forged host identity on a read request", async () => {
    const server = createDaemonHttpServer({
      bindHost: "127.0.0.1",
      port: 0,
      externalData: { allowedOrigins: ["http://allowed.test"] },
    } as never);
    const baseUrl = await listen(server);
    const response = await fetch(`${baseUrl}/api/content/blobs/${"a".repeat(64)}`, {
      headers: { "x-agent-canvas-host-id": "forged-host" },
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Incomplete signed request headers." });
  });

  test("daemon HTTP verifies a signed external-data GET once at the central boundary", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-canvas-signed-file-import-http-"));
    temporaryDirectories.push(root);
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const contentStore = createContentStore({
      db,
      rootDir: join(root, "content"),
      locationId: "main-test",
      now: () => "2026-07-29T12:00:00.000Z",
    });
    const fileImports = createFileImportService({
      db,
      contentStore,
      stagingRoot: join(root, "staging"),
      hostId: "main-test",
      now: () => "2026-07-29T12:00:00.000Z",
      assertLocalWritable: () => undefined,
      limits: { minFreeBytes: 0 },
    });
    await fileImports.initialize();
    const keys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const server = createDaemonHttpServer({
      bindHost: "127.0.0.1",
      port: 0,
      getTrustRecord: (hostId: string) =>
        hostId === "remote-host" ? { publicKey: keys.publicKey } : undefined,
      externalData: {
        allowedOrigins: ["http://allowed.test"],
        fileImports,
      },
    } as never);
    const baseUrl = await listen(server);
    const timestamp = new Date().toISOString();
    const nonce = "signed-file-import-list";
    const path = "/api/file-imports";
    const response = await fetch(`${baseUrl}${path}`, {
      headers: {
        "x-agent-canvas-host-id": "remote-host",
        "x-agent-canvas-timestamp": timestamp,
        "x-agent-canvas-nonce": nonce,
        "x-agent-canvas-signature": signPayload(
          keys.privateKey,
          requestSignaturePayload("GET", path, timestamp, nonce, ""),
        ),
      },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  test("CORS preflight permits the scoped upload headers", async () => {
    const server = createDaemonHttpServer({
      bindHost: "127.0.0.1",
      port: 0,
      externalData: { allowedOrigins: ["http://allowed.test"] },
    } as never);
    const baseUrl = await listen(server);
    const response = await fetch(`${baseUrl}/api/file-imports/import/files/file/content`, {
      method: "OPTIONS",
      headers: { origin: "http://allowed.test" },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-headers")).toContain(
      "x-agent-canvas-upload-capability",
    );
    expect(response.headers.get("access-control-allow-headers")).toContain("content-range");
    expect(response.headers.get("access-control-allow-origin")).toBe("http://allowed.test");

    const denied = await fetch(`${baseUrl}/api/file-imports`, {
      method: "OPTIONS",
      headers: { origin: "https://drive-by.example" },
    });
    expect(denied.status).toBe(403);
  });
});

async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP server did not bind.");
  return `http://127.0.0.1:${address.port}`;
}

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function pngHeader(width: number, height: number) {
  const bytes = Buffer.from("89504e470d0a1a0a0000000d4948445200000000000000000806000000", "hex");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

async function putAll(
  baseUrl: string,
  importId: string,
  fileId: string,
  capability: string,
  bytes: Uint8Array,
  imageEdit = false,
) {
  const response = await fetch(
    `${baseUrl}/api/${imageEdit ? "image-edits" : "file-imports"}/${encodeURIComponent(importId)}/files/${encodeURIComponent(fileId)}/content`,
    {
      method: "PUT",
      headers: {
        "content-range": `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}`,
        "x-agent-canvas-upload-capability": capability,
        "x-agent-canvas-actor-id": "editor",
      },
      body: new Uint8Array(bytes).buffer,
    },
  );
  expect(response.status).toBe(200);
}
