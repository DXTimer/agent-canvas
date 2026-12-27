import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { SessionRecord, SessionRuntimeState } from "@agent-canvas/shared";
import { deriveSessionBucket } from "@agent-canvas/shared";
import { createDaemonHttpServer } from "./http-server";
import { requestSignaturePayload, signPayload } from "./auth/signing";

test("REST, bootstrap and SSE project current observation evidence; peers retain the checkpoint", async () => {
  const timestamp = "2026-10-06T00:00:00.000Z";
  const runtimeState: SessionRuntimeState = {
    activity: { "claude-hooks": { source: "claude-hooks", activity: "running", timestamp } },
    children: {},
    attention: {},
  };
  for (let index = 0; index < 12_000; index++)
    runtimeState.attention[`claude-hooks:child-${index % 20}:request-${index}`] = {
      id: `request-${index}`,
      kind: "approval",
      state: "resolved",
      source: "claude-hooks",
      timestamp,
      threadId: `child-${index % 20}`,
      parentThreadId: "root",
      reason: "Previously completed permission request.",
    };
  runtimeState.attention["claude-hooks:root:pending"] = {
    id: "pending",
    kind: "input",
    state: "waiting",
    source: "claude-hooks",
    timestamp,
  };
  const session: SessionRecord = {
    id: "session",
    hostId: "host",
    contextId: "context",
    runtimeAdapter: "claude-code",
    status: "running",
    title: "Work",
    prompt: "Work",
    createdAt: timestamp,
    updatedAt: timestamp,
    runtimeState,
    transport: "claude-pty",
    runtimeAttachment: { state: "attached", recoverable: true },
  };
  const keys = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const eventBus = new EventEmitter();
  const server = createDaemonHttpServer({
    bindHost: "127.0.0.1",
    port: 0,
    getTrustRecord: (id: string) => (id === "peer" ? { publicKey: keys.publicKey } : undefined),
    externalData: { allowedOrigins: [] },
    humanControl: { allowedOrigins: [] },
    backupActions: {},
    hostActions: {},
    projectActions: {},
    secretsActions: {},
    attentionActions: {},
    workActions: {},
    speechActions: {},
    canvasActions: {},
    previewActions: {},
    libraryActions: {},
    usageActions: {},
    integrations: {},
    integrationMcp: {},
    integrationSetupMcp: {},
    credentialBackends: { allowedOrigins: [] },
    workflowActions: {},
    contextWorkActions: {},
    sessionActions: { listSessions: () => [session], fleetSessions: async () => [session] },
    systemActions: {
      snapshot: async () => ({ sessions: [session] }),
      bootstrap: async () => ({ sessions: [session] }),
    },
    eventsActions: {
      eventBus,
      now: () => timestamp,
      localHostId: "host",
      listHosts: () => [],
      isFleetRemoteHost: () => false,
    },
  } as unknown as Parameters<typeof createDaemonHttpServer>[0]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind.");
  const base = `http://127.0.0.1:${address.port}`;
  const streamAbort = new AbortController();
  try {
    for (const path of ["/api/sessions", "/api/snapshot", "/api/bootstrap"]) {
      const response = await fetch(base + path + "?runtime_state=read");
      expect(response.status).toBe(200);
      const body = await response.json();
      const read = (Array.isArray(body) ? body[0] : body.sessions[0]) as SessionRecord;
      expect(Object.keys(read.runtimeState!.attention)).toHaveLength(1);
      expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThan(4_000);
      expect(read.transport).toBe(session.transport);
      expect(read.runtimeAttachment).toEqual(session.runtimeAttachment);
      expect(deriveSessionBucket(read)).toBe("input");
    }
    const legacy = await (await fetch(base + "/api/sessions")).json();
    expect(Object.keys(legacy[0].runtimeState.attention)).toHaveLength(12_001);
    const local = await (await fetch(base + "/api/sessions?scope=local&runtime_state=read")).json();
    expect(Object.keys(local[0].runtimeState.attention)).toHaveLength(12_001);
    const path = "/api/sessions?runtime_state=read";
    const at = new Date().toISOString();
    const nonce = randomUUID();
    const peer = await fetch(base + path, {
      headers: {
        "x-agent-canvas-host-id": "peer",
        "x-agent-canvas-timestamp": at,
        "x-agent-canvas-nonce": nonce,
        "x-agent-canvas-signature": signPayload(
          keys.privateKey,
          requestSignaturePayload("GET", path, at, nonce, ""),
        ),
      },
    });
    expect(peer.status).toBe(200);
    expect(Object.keys((await peer.json())[0].runtimeState.attention)).toHaveLength(12_001);
    const stream = await fetch(base + "/api/events/stream?runtime_events=none&runtime_state=read", {
      signal: streamAbort.signal,
    });
    const reader = stream.body!.getReader();
    await reader.read(); // hello: the production handler's listener is now attached.
    eventBus.emit("delta", { kind: "session_status", session });
    const frame = new TextDecoder().decode((await reader.read()).value);
    const delta = JSON.parse(frame.trim().slice(6));
    expect(Object.keys(delta.session.runtimeState.attention)).toHaveLength(1);
    expect(Buffer.byteLength(frame)).toBeLessThan(4_000);
    expect(Object.keys(runtimeState.attention)).toHaveLength(12_001);
  } finally {
    streamAbort.abort();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});
