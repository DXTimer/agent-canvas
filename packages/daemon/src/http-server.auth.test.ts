import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createDaemonHttpServer } from "./http-server";
import { requestSignaturePayload, signPayload } from "./auth/signing";

const keys = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const servers: ReturnType<typeof createDaemonHttpServer>[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  }
});

async function startServer() {
  let reads = 0;
  const list = () => {
    reads += 1;
    return [];
  };
  // Exercise the production dispatcher and Ed25519/replay verifier over TCP.
  // Only unrelated services and the selected metadata records are stand-ins.
  const server = createDaemonHttpServer({
    bindHost: "127.0.0.1",
    port: 0,
    getTrustRecord: (id: string) => (id === "peer" ? { publicKey: keys.publicKey } : undefined),
    externalData: { allowedOrigins: [] },
    humanControl: { allowedOrigins: [] },
    backupActions: {},
    systemActions: {},
    hostActions: {},
    sessionActions: {},
    projectActions: {},
    secretsActions: {},
    attentionActions: {},
    speechActions: {},
    canvasActions: {},
    eventsActions: {},
    previewActions: {},
    libraryActions: {},
    usageActions: {},
    integrationMcp: {},
    integrationSetupMcp: {},
    credentialBackends: { allowedOrigins: [] },
    workflowActions: {},
    integrations: {
      catalog: { snapshot: list, listInstances: list },
      fulfillment: { listBindings: list },
      authorizations: { listRequests: list },
    },
    contextWorkActions: { listTemplates: list, listRuns: list },
  } as unknown as Parameters<typeof createDaemonHttpServer>[0]);
  // A remote-address fixture makes the non-loopback boundary deterministic;
  // tests never need a real fleet peer or an externally listening socket.
  server.on("connection", (socket) => {
    Object.defineProperty(socket, "remoteAddress", { value: "100.64.0.9" });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind.");
  return { base: `http://127.0.0.1:${address.port}`, reads: () => reads };
}

function signedHeaders(path: string) {
  const timestamp = new Date().toISOString();
  const nonce = randomUUID();
  return {
    "x-agent-canvas-host-id": "peer",
    "x-agent-canvas-timestamp": timestamp,
    "x-agent-canvas-nonce": nonce,
    "x-agent-canvas-signature": signPayload(
      keys.privateKey,
      requestSignaturePayload("GET", path, timestamp, nonce, ""),
    ),
  };
}

for (const path of [
  "/api/integrations",
  "/api/integration-instances",
  "/api/integration-authorization-bindings",
  "/api/integration-authorization-requests",
  "/api/work/templates",
  "/api/work/runs",
]) {
  test(`daemon authenticates ${path} once, rejects replay, and accepts the next fresh request`, async () => {
    const server = await startServer();
    const headers = signedHeaders(path);
    const accepted = await fetch(`${server.base}${path}`, { headers });
    expect({ status: accepted.status, body: await accepted.json() }).toEqual({
      status: 200,
      body: [],
    });
    expect(server.reads()).toBe(1);

    const replay = await fetch(`${server.base}${path}`, { headers });
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: "Signed request nonce was already used." });
    expect(server.reads()).toBe(1);

    const next = await fetch(`${server.base}${path}`, { headers: signedHeaders(path) });
    expect(next.status).toBe(200);
    expect(await next.json()).toEqual([]);
    expect(server.reads()).toBe(2);
  });

  test(`daemon denies unsigned, untrusted, incomplete, and invalid ${path} reads before dispatch`, async () => {
    const server = await startServer();
    const invalidHeaders: Record<string, string>[] = [
      {},
      { ...signedHeaders(path), "x-agent-canvas-host-id": "untrusted" },
      { "x-agent-canvas-host-id": "peer" },
      { ...signedHeaders(path), "x-agent-canvas-signature": "invalid" },
    ];
    for (const headers of invalidHeaders) {
      const denied = await fetch(`${server.base}${path}`, { headers });
      expect(denied.status).toBe(401);
      await denied.arrayBuffer();
      expect(server.reads()).toBe(0);
    }
  });
}
