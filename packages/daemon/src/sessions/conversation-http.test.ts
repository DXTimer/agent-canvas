import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createServer, type Server } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type {
  ConversationAttachment,
  FilesystemContextRecord,
  HostRecord,
  SessionRecord,
  StartSessionRequest,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { signedRequestHeaders } from "../auth/signed-requests";
import { verifySignedRequestIfRequired } from "../auth/signed-mutations";
import { createConversationService } from "./conversation-service";
import { createConversationHttpHandler } from "./conversation-http";
import { createConversationPreparationHttpHandler } from "./conversation-preparation-http";
import type { ProviderService } from "./provider-runtime/provider-service";
import { projectConversationEvent } from "./conversation-store";

const servers: Server[] = [],
  directories: string[] = [],
  databases: Database[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const db of databases.splice(0)) db.close();
  for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});
async function fixture(workspace?: string) {
  const db = new Database(":memory:");
  databases.push(db);
  initializeDaemonDatabase(db);
  const dataDir = await mkdtemp(join(tmpdir(), "canvas-conversation-http-"));
  directories.push(dataDir);
  const session = { id: "s", contextId: "ctx", status: "running" } as SessionRecord;
  const service = createConversationService({
    db,
    client: createLoopbackDbClient(db),
    reader: createLoopbackDbClient(db),
    dataDir,
    getSession: (id) => (id === "s" || id === "other" ? { ...session, id } : undefined),
    getContext: (id) =>
      workspace && id === "ctx" ? ({ id, path: workspace } as FilesystemContextRecord) : undefined,
    providers: () =>
      ({
        getBinding: () => ({ sessionId: "s" }),
        providerFor: () => ({}),
      }) as unknown as ProviderService,
    assertWritable: () => {},
    assertInputAllowed: () => {},
    emit: async () => {},
  });
  return { db, service, session };
}

test("actual session, draft and owning-host HTTP context previews read workspace files and deny unknown skills", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "canvas-preview-http-"));
  directories.push(workspace);
  await writeFile(join(workspace, "preview.ts"), "export const actualPreview = true;\n");
  const f = await fixture(workspace);
  const sessionHandler = createConversationHttpHandler({
    service: f.service,
    getSession: (id) => (id === "s" ? f.session : undefined),
    remoteHostForSession: async () => null,
    assertHostWritable() {},
    fetchRemote() {
      throw new Error("Unexpected forwarding");
    },
  });
  const draftHandler = createConversationPreparationHttpHandler({
    service: f.service,
    localHostId: "owner",
    getContext: (id) =>
      id === "ctx" ? ({ id, path: workspace } as FilesystemContextRecord) : undefined,
    findHost: () => undefined,
    catalog: async () => ({ models: [], skills: [], commands: [], configOptions: [] }),
    assertHostWritable() {},
    fetchRemote() {
      throw new Error("Unexpected forwarding");
    },
  });
  const ownerUrl = await listen(
    async (request, response, url) =>
      (await sessionHandler(request, response, url)) ||
      (await draftHandler(request, response, url)),
  );
  const host = {
    id: "owner",
    address: ownerUrl,
    capabilities: [
      { id: "coding.conversation.v1", available: true, label: "Conversation", values: ["1"] },
    ],
  } as HostRecord;
  const proxyUrl = await listen(
    createConversationPreparationHttpHandler({
      service: f.service,
      localHostId: "controller",
      getContext: () => undefined,
      findHost: (id) => (id === host.id ? host : undefined),
      catalog: async () => ({ models: [], skills: [], commands: [], configOptions: [] }),
      assertHostWritable() {},
      fetchRemote: (remote, path, init) => fetch(`${remote.address}${path}`, init),
    }),
  );
  const draftId = crypto.randomUUID();
  for (const url of [
    `${ownerUrl}/api/sessions/s/conversation/context-preview?kind=file&path=preview.ts`,
    `${ownerUrl}/api/conversation/drafts/${draftId}/context-preview?kind=file&path=preview.ts&contextId=ctx`,
    `${proxyUrl}/api/conversation/drafts/${draftId}/context-preview?kind=file&path=preview.ts&contextId=ctx&hostId=owner`,
  ]) {
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      kind: "text",
      text: "export const actualPreview = true;\n",
    });
  }
  const unknown = await fetch(
    `${ownerUrl}/api/conversation/drafts/${draftId}/context-preview?kind=skill&path=preview.ts&contextId=ctx&providerInstanceId=provider`,
  );
  expect(unknown.status).toBe(404);
});
async function listen(handler: ReturnType<typeof createConversationHttpHandler>) {
  const server = createServer((request, response) => {
    void handler(request, response, new URL(request.url!, "http://localhost"))
      .then((handled) => {
        if (!handled) {
          response.statusCode = 404;
          response.end();
        }
      })
      .catch((error: { status?: number; message: string }) => {
        response.statusCode = error.status ?? 500;
        response.end(JSON.stringify({ error: error.message }));
      });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  return `http://127.0.0.1:${address.port}`;
}

test("tool output HTTP pages are bounded, session scoped and reject replaced versions", async () => {
  const f = await fixture();
  const output = "😀 command output\n".repeat(10_000);
  const tool = {
    sessionId: "s",
    providerInstanceId: "p",
    providerKind: "codex-cli" as const,
    timestamp: "now",
    type: "tool_call" as const,
    toolCallId: "bulk/a",
    name: "shell",
    status: "completed" as const,
    outputMode: "snapshot" as const,
    output,
  };
  const retained = projectConversationEvent(f.db, tool, 1) as typeof tool & {
    outputRef: import("@agent-canvas/shared").ToolOutputReference;
  };
  const base = await listen(
    createConversationHttpHandler({
      service: f.service,
      getSession: (id) => (id === "s" || id === "other" ? { ...f.session, id } : undefined),
      remoteHostForSession: async () => null,
      assertHostWritable() {},
      fetchRemote() {
        throw new Error("Unexpected forwarding");
      },
    }),
  );
  const path = `/conversation/tool-output/${encodeURIComponent(retained.outputRef.id)}`;
  let restored = "",
    afterChunk: number | undefined;
  do {
    const query = `?version=${retained.outputRef.version}${afterChunk === undefined ? "" : `&afterChunk=${afterChunk}`}`;
    const response = await fetch(`${base}/api/sessions/s${path}${query}`);
    expect(response.status).toBe(200);
    const page = (await response.json()) as import("@agent-canvas/shared").ToolOutputPage;
    expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(64 * 1024);
    restored += page.text;
    afterChunk = page.afterChunk;
  } while (afterChunk !== undefined);
  expect(restored).toBe(output);
  expect(
    (await fetch(`${base}/api/sessions/other${path}?version=${retained.outputRef.version}`)).status,
  ).toBe(404);
  expect((await fetch(`${base}/api/sessions/s${path}?version=9007199254740992`)).status).toBe(400);
  projectConversationEvent(f.db, { ...tool, output: "replacement" }, 2);
  expect(
    (await fetch(`${base}/api/sessions/s${path}?version=${retained.outputRef.version}`)).status,
  ).toBe(404);
});

test("caller cancellation is checked after waiting for serialized queue admission", async () => {
  const f = await fixture();
  let release!: () => void;
  let cancelled = false;
  const lock = f.service.withIdleSession(
    "s",
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  const pending = f.service.submit(
    "s",
    "automation_cancelled",
    { text: "Cancelled prompt" },
    "queue",
    () => {
      if (cancelled) throw new Error("Automation cancelled");
    },
  );
  cancelled = true;
  release();
  await lock;
  await expect(pending).rejects.toThrow("Automation cancelled");
  expect(f.db.query("SELECT COUNT(*) AS count FROM conversation_submissions").get()).toEqual({
    count: 0,
  });
});

test("signed owning-host proxy preserves binary uploads and keeps attachment reads scoped", async () => {
  const f = await fixture();
  const keys = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const owner = createConversationHttpHandler({
    service: f.service,
    getSession: (id) => (id === "s" || id === "other" ? f.session : undefined),
    remoteHostForSession: async () => null,
    assertHostWritable: () => {},
    fetchRemote: () => {
      throw new Error("unexpected forwarding");
    },
  });
  const ownerUrl = await listen(async (request, response, url) => {
    await verifySignedRequestIfRequired(request, url, () => ({ publicKey: keys.publicKey }));
    return owner(request, response, url);
  });
  const host = {
    id: "owner",
    address: ownerUrl,
    capabilities: [
      { id: "coding.conversation.v1", available: true, label: "Conversation", values: ["1"] },
    ],
  } as HostRecord;
  const proxy = createConversationHttpHandler({
    service: f.service,
    getSession: () => undefined,
    remoteHostForSession: async () => host,
    assertHostWritable: () => {},
    fetchRemote: (remote, path, init) => {
      const targetUrl = `${remote.address}${path}`;
      return fetch(targetUrl, {
        ...init,
        headers: signedRequestHeaders({
          targetUrl,
          init,
          hostId: "controller",
          privateKey: keys.privateKey,
          timestamp: new Date().toISOString(),
          nonce: crypto.randomUUID(),
        }),
      });
    },
  });
  const proxyUrl = await listen(proxy);
  const bytes = Uint8Array.from({ length: 8192 }, (_, index) => index % 256);
  const uploaded = await fetch(
    `${proxyUrl}/api/sessions/s/conversation/attachments?name=sample.bin`,
    { method: "POST", body: bytes, headers: { "content-type": "application/octet-stream" } },
  );
  expect(uploaded.status).toBe(201);
  const { attachment } = (await uploaded.json()) as { attachment: ConversationAttachment };
  expect(attachment.path).toBeUndefined();
  const preview = await fetch(`${proxyUrl}${attachment.url}`);
  expect(preview.headers.get("content-security-policy")).toBe("sandbox");
  expect(new Uint8Array(await preview.arrayBuffer())).toEqual(bytes);
  expect(
    (await fetch(`${proxyUrl}/api/sessions/other/conversation/attachments/${attachment.id}`))
      .status,
  ).toBe(404);
});

test("initial draft attachment claims are durable, idempotent for the same session and reject cross-session reuse", async () => {
  const f = await fixture(),
    draftId = crypto.randomUUID();
  const handler = createConversationPreparationHttpHandler({
    service: f.service,
    localHostId: "local",
    getContext: () => undefined,
    findHost: () => undefined,
    catalog: async () => ({ models: [], skills: [], commands: [], configOptions: [] }),
    assertHostWritable: () => {},
    fetchRemote: () => {
      throw new Error("unexpected forwarding");
    },
  });
  const base = await listen(handler);
  const response = await fetch(
    `${base}/api/conversation/drafts/${draftId}/attachments?name=notes.txt`,
    { method: "POST", body: "attachment context", headers: { "content-type": "text/plain" } },
  );
  const { attachment } = (await response.json()) as { attachment: ConversationAttachment };
  expect(response.status).toBe(201);
  const request: StartSessionRequest = {
    runtimeAdapter: "codex-cli",
    prompt: "",
    initialDraftId: draftId,
    initialInput: { text: "", attachments: [attachment] },
  };
  await f.service.prepareInitial(f.session, request);
  expect(request.initialInput!.attachments![0]!.path).toContain("notes.txt");
  expect(request.initialInput!.attachments![0]!.url).toBe(
    `/api/sessions/s/conversation/attachments/${attachment.id}`,
  );
  const retry: StartSessionRequest = {
    ...request,
    initialInput: { text: "", attachments: [attachment] },
  };
  await f.service.prepareInitial(f.session, retry);
  const other: StartSessionRequest = {
    ...request,
    initialInput: { text: "", attachments: [attachment] },
  };
  await expect(f.service.prepareInitial({ ...f.session, id: "other" }, other)).rejects.toThrow(
    "another session",
  );
  expect((await fetch(`${base}${attachment.url}`)).status).toBe(404);
});

test("explicit attachment copies keep launch history reusable and require the actual source scope", async () => {
  const f = await fixture(),
    originalId = crypto.randomUUID(),
    launchId = crypto.randomUUID();
  const { attachment: original } = await f.service.uploadDraft(
    originalId,
    "context.txt",
    "text/plain",
    Buffer.from("retained context"),
  );
  const handler = createConversationPreparationHttpHandler({
    service: f.service,
    localHostId: "local",
    getContext: () => undefined,
    findHost: () => undefined,
    catalog: async () => ({ models: [], skills: [], commands: [], configOptions: [] }),
    assertHostWritable: () => {},
    fetchRemote: () => {
      throw new Error("unexpected forwarding");
    },
  });
  const base = await listen(handler);
  const copy = await fetch(
    `${base}/api/conversation/drafts/${launchId}/attachments/${original.id}/copy`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceScope: `draft:${originalId}` }),
    },
  );
  expect(copy.status).toBe(201);
  const { attachment } = (await copy.json()) as { attachment: ConversationAttachment };
  expect(attachment.id).not.toBe(original.id);
  await f.service.prepareInitial(f.session, {
    runtimeAdapter: "codex-cli",
    prompt: "",
    initialDraftId: launchId,
    initialInput: { text: "", attachments: [attachment] },
  });
  expect((await f.service.draftAttachment(originalId, original.id!)).bytes.toString()).toBe(
    "retained context",
  );
  expect((await f.service.attachment("s", attachment.id!)).bytes.toString()).toBe(
    "retained context",
  );
  await expect(
    f.service.copyAttachmentToDraft(crypto.randomUUID(), `draft:${launchId}`, original.id!),
  ).rejects.toThrow("no longer available");
});

test("actual HTTP refuses an old owning host before forwarding a new conversation request", async () => {
  const f = await fixture();
  let forwarded = 0;
  const handler = createConversationHttpHandler({
    service: f.service,
    getSession: () => undefined,
    remoteHostForSession: async () => ({ id: "old", capabilities: [] }) as unknown as HostRecord,
    assertHostWritable: () => {},
    fetchRemote: async () => {
      forwarded++;
      return Response.json({});
    },
  });
  const base = await listen(handler);
  for (const [method, path] of [
    ["GET", "conversation"],
    ["POST", "conversation/turns"],
    ["POST", "conversation/interrupt"],
  ]) {
    const response = await fetch(`${base}/api/sessions/s/${path}`, {
      method,
      ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
    });
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("does not advertise coding.conversation.v1");
  }
  expect(forwarded).toBe(0);
});

test("session clipboard copies own independent bytes and embedded screenshots resolve canonical metadata", async () => {
  const f = await fixture();
  const draftId = crypto.randomUUID();
  const original = (
    await f.service.uploadDraft(draftId, "screen.png", "image/png", Buffer.from("image-proof"))
  ).attachment;
  const base = await listen(
    createConversationHttpHandler({
      service: f.service,
      getSession: () => f.session,
      remoteHostForSession: async () => null,
      assertHostWritable: () => {},
      fetchRemote: async () => {
        throw new Error("unexpected forwarding");
      },
    }),
  );
  const response = await fetch(
    `${base}/api/sessions/s/conversation/attachments/${original.id}/copy`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceScope: `draft:${draftId}` }),
    },
  );
  expect(response.status).toBe(201);
  const { attachment } = (await response.json()) as { attachment: ConversationAttachment };
  expect(attachment.id).not.toBe(original.id);
  expect((await f.service.attachment("s", attachment.id!)).bytes.toString()).toBe("image-proof");
  expect((await f.service.draftAttachment(draftId, original.id!)).bytes.toString()).toBe(
    "image-proof",
  );
  const receipt = await f.service.submit("s", "preview-copy", {
    text: "Review this",
    contexts: [
      {
        id: "preview",
        kind: "preview",
        label: "Preview",
        attachments: [
          {
            ...attachment,
            url: "https://untrusted.invalid/file",
            path: "/private-not-authorized",
            name: "forged.png",
          },
        ],
      },
    ],
  });
  expect(receipt.submission.input.attachments).toHaveLength(1);
  expect(receipt.submission.input.contexts?.[0]?.attachments?.[0]).toMatchObject({
    name: "screen.png",
    url: attachment.url,
  });
  expect(JSON.stringify(receipt.submission.input)).not.toContain("private-not-authorized");
  expect(JSON.stringify(receipt.submission.input)).not.toContain("untrusted.invalid");
  await expect(f.service.copyAttachmentToSession("other", "other", attachment.id!)).rejects.toThrow(
    "no longer available",
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
});
