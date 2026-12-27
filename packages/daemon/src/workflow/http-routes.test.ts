import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { WorkflowSubject } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import type { TrustRecord } from "../auth/trust";
import { signedRequestHeaders } from "../auth/signed-requests";
import { createWorkflowAuthoringProposalStore } from "./authoring-proposals";
import { createDaemonHttpServer } from "../http-server";
import { createWorkflowActions } from "./actions";
import type { WorkflowAttentionRouteActions } from "./attention-http-routes";
import type { WorkflowEvaluationContextRevisionActions } from "./evaluation-context-revision-actions";
import type { BrowserTargetCatalog } from "./browser-target-catalog";
import type { WorkflowExternalEventCatalogReadService } from "./workflow-external-event-catalog-http-routes";
import type { WorkflowHeraldManagementService } from "./herald-management";
import { WORKFLOW_EXTRACTION_REQUEST_BODY_LIMIT_BYTES } from "./extraction-http-routes";
import { createWorkflowStore } from "./store";
import { WORKFLOW_REQUEST_BODY_LIMIT_BYTES, enforceWorkflowRequestBodyLimit } from "./http-routes";

const SUBJECT: WorkflowSubject = { kind: "pull_request", pullRequestId: "pr-1" };
const HEAD_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const T0 = "2026-08-16T12:00:00.000Z";
const ALLOWED_ORIGIN = "http://localhost:5173";

const temporaryDirectories: string[] = [];
const openHarnesses: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (openHarnesses.length) {
    const close = openHarnesses.pop();
    if (close) await close();
  }
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function databaseFile(name: string): string {
  const directory = mkdtempSync(join(tmpdir(), `agent-canvas-wf-http-${name}-`));
  temporaryDirectories.push(directory);
  return join(directory, "daemon.sqlite");
}

type HarnessOptions = {
  denyWrites?: boolean;
  ids?: string[];
  workflowAttentionActions?: WorkflowAttentionRouteActions;
  workflowEvaluationContextRevisionActions?: WorkflowEvaluationContextRevisionActions;
  workflowExtraction?: Parameters<typeof createDaemonHttpServer>[0]["workflowExtraction"];
  workflowBrowserTargetCatalog?: BrowserTargetCatalog;
  workflowExternalEventCatalog?: WorkflowExternalEventCatalogReadService;
  workflowHeraldManagement?: WorkflowHeraldManagementService;
  trust?: TrustRecord;
  authoringPrimitives?: NonNullable<
    Parameters<typeof createDaemonHttpServer>[0]["workflowActions"]
  >["authoringPrimitives"];
};

/**
 * The REAL daemon HTTP server on an ephemeral port, with real workflow actions
 * over a real file-backed database. Unrelated subsystems are passed as empty
 * stand-ins because the workflow handler owns its namespace and is dispatched
 * first, so no request in this file reaches them — but origin enforcement,
 * signed-request verification, body limits, and the global error handler are all
 * the production code paths.
 */
async function startHarness(file: string, options: HarnessOptions = {}) {
  const raw = new Database(file);
  initializeDaemonDatabase(raw);
  const store = createWorkflowStore({ db: raw, now: () => T0 });
  const proposals = createWorkflowAuthoringProposalStore(raw, store);
  const queue = [...(options.ids ?? [])];
  let counter = 0;
  const actions = createWorkflowActions({
    store,
    assertLocalWritable: (action) => {
      if (options.denyWrites) {
        throw Object.assign(new Error(`${action} is not permitted on a read-only host.`), {
          status: 403,
        });
      }
    },
    now: () => T0,
    newId: () => queue.shift() ?? `generated-${(counter += 1)}`,
  });
  actions.registerProcedures();

  const unrelatedSubsystems = {
    backupActions: {},
    systemActions: {},
    hostActions: {},
    sessionActions: {},
    projectActions: {},
    secretsActions: {},
    attentionActions: {},
    canvasActions: {},
    eventsActions: {},
    libraryActions: {},
    usageActions: {},
    integrations: {},
    integrationMcp: {},
    integrationSetupMcp: {},
    contextWorkActions: {},
    credentialBackends: { allowedOrigins: [ALLOWED_ORIGIN] },
  };

  const server = createDaemonHttpServer({
    bindHost: "127.0.0.1",
    port: 0,
    getTrustRecord: (id: string) => (options.trust?.hostId === id ? options.trust : undefined),
    externalData: { allowedOrigins: [ALLOWED_ORIGIN] },
    humanControl: { allowedOrigins: [ALLOWED_ORIGIN] },
    workflowActions: {
      ...actions,
      authoringProposals: proposals,
      authoringPrimitives: options.authoringPrimitives,
    },
    workflowAttentionActions: options.workflowAttentionActions,
    workflowEvaluationContextRevisionActions: options.workflowEvaluationContextRevisionActions,
    workflowExtraction: options.workflowExtraction,
    workflowBrowserTargetCatalog: options.workflowBrowserTargetCatalog,
    workflowExternalEventCatalog: options.workflowExternalEventCatalog,
    workflowHeraldManagement: options.workflowHeraldManagement,
    ...unrelatedSubsystems,
  } as unknown as Parameters<typeof createDaemonHttpServer>[0]);

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;

  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    raw.close();
  };
  openHarnesses.push(close);
  return { base, port: address.port, store, actions, proposals, raw, close };
}

test("authoring primitive relay requires the signed bound host and exact session", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const calls: unknown[] = [];
  const harness = await startHarness(databaseFile("authoring-primitive-relay"), {
    trust: {
      hostId: "agent-host",
      publicKey,
      pairedAt: T0,
      updatedAt: T0,
      approvedRoots: ["/projects"],
      allowedRuntimeAdapters: ["claude-code"],
      readOnly: false,
      terminalPermission: false,
      allowedSourceSensitivities: ["public"],
    },
    authoringPrimitives: async (...args) => {
      calls.push(args);
      return { owner: "proposal-host", nativeRuntimes: [] };
    },
  });
  const proposal = harness.proposals.create({
    goal: "Author workflow",
    hostId: "agent-host",
    runtimeAdapter: "claude-code",
    providerInstanceId: "claude-sdk",
  });
  harness.proposals.bindLaunch(proposal.id, "launch", "bound-session");
  const path = `${harness.base}/api/workflows/authoring-proposals/${proposal.id}/agent-primitives`;
  const body = { agentSessionId: "bound-session", operation: "discover", request: {} };
  const send = (payload: object, signed: boolean) => {
    const init = {
      method: "POST",
      body: JSON.stringify(payload),
      headers: { "content-type": "application/json" },
    };
    return fetch(path, {
      ...init,
      headers: signed
        ? signedRequestHeaders({
            targetUrl: path,
            init,
            hostId: "agent-host",
            privateKey,
            timestamp: new Date().toISOString(),
            nonce: randomUUID(),
          })
        : init.headers,
    });
  };
  expect((await send(body, false)).status).toBe(403);
  expect((await send({ ...body, agentSessionId: "stale-session" }, true)).status).toBe(403);
  expect((await send({ ...body, operation: "activate" }, true)).status).toBe(400);
  const other = harness.proposals.create({
    goal: "Other",
    hostId: "different-host",
    runtimeAdapter: "claude-code",
    providerInstanceId: "claude-sdk",
  });
  harness.proposals.bindLaunch(other.id, "other-launch", "bound-session");
  const otherUrl = `${harness.base}/api/workflows/authoring-proposals/${other.id}/agent-primitives`;
  const otherInit = {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  };
  expect(
    (
      await fetch(otherUrl, {
        ...otherInit,
        headers: signedRequestHeaders({
          targetUrl: otherUrl,
          init: otherInit,
          hostId: "agent-host",
          privateKey,
          timestamp: new Date().toISOString(),
          nonce: randomUUID(),
        }),
      })
    ).status,
  ).toBe(403);
  expect(calls).toEqual([]);
  const accepted = await send(body, true);
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ owner: "proposal-host", nativeRuntimes: [] });
  expect(calls).toEqual([[proposal.id, "discover", {}]]);
});

test("production daemon dispatch exposes the Herald source management contract", async () => {
  const calls: string[] = [];
  const management = {
    list: () => ({ sources: [] }),
    bootstrap: (request: unknown) => {
      calls.push(
        `bootstrap:${String((request as { credentialRefSelector: string }).credentialRefSelector)}`,
      );
      return {
        source: {
          id: "herald-source-1",
          status: "disabled",
          configuration: "configured",
          connection: "unchecked",
          readiness: "unknown",
        },
      };
    },
  } as never;
  const harness = await startHarness(databaseFile("herald-management"), {
    workflowHeraldManagement: management,
  });
  const key = { kid: `hak_${"a".repeat(64)}`, keyVersion: 1, publicKey: "A".repeat(43) };
  const request = {
    integrationId: "github-codex-accept-e",
    queue: {
      serviceInstanceId: "service-1",
      customerId: "customer-1",
      endpointName: "issues",
      incarnation: "inc-1",
    },
    repositoryId: "123",
    dataUrl: "https://herald.example",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: "service-1",
    pinnedAudience: "issues",
    pinnedRingRevision: 1,
    pinnedAssertionKeys: [key],
  };
  const response = await fetch(
    `${harness.base}/api/workflows/external-triggers/sources/bootstrap`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    },
  );
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).not.toContain("keychain:herald");
  expect(calls).toEqual(["bootstrap:keychain:herald"]);
  const invalid = await fetch(`${harness.base}/api/workflows/external-triggers/sources/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...request, unexpected: true }),
  });
  expect(invalid.status).toBe(400);
  expect(calls).toHaveLength(1);
});

test("production composition exposes the sanitized browser target catalog", async () => {
  let reads = 0;
  const harness = await startHarness(databaseFile("workflow-browser-targets"), {
    workflowBrowserTargetCatalog: {
      async list() {
        reads += 1;
        return {
          version: 1,
          targets: [
            {
              version: 1,
              targetId: "review-page",
              contextId: "context-1",
              trackedHtmlPath: "artifacts/review.html",
              availability: "context_available",
            },
          ],
        };
      },
    },
  });

  const accepted = await fetch(`${harness.base}/api/workflow-browser-targets`, allowed());
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({
    version: 1,
    targets: [
      {
        version: 1,
        targetId: "review-page",
        contextId: "context-1",
        trackedHtmlPath: "artifacts/review.html",
        availability: "context_available",
      },
    ],
  });
  expect(reads).toBe(1);

  const rejected = await fetch(
    `${harness.base}/api/workflow-browser-targets?targetId=review-page`,
    allowed(),
  );
  expect(rejected.status).toBe(400);
  expect(reads).toBe(1);
});

test("production composition exposes the credential-free external event catalog", async () => {
  let reads = 0;
  const harness = await startHarness(databaseFile("workflow-external-events"), {
    workflowExternalEventCatalog: {
      catalog() {
        reads += 1;
        return { contracts: [], options: [], unavailableOptions: [] };
      },
    },
  });

  const accepted = await fetch(`${harness.base}/api/workflow-external-event-catalog`, allowed());
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({
    contracts: [],
    options: [],
    unavailableOptions: [],
  });
  expect(reads).toBe(1);

  const rejected = await fetch(
    `${harness.base}/api/workflow-external-event-catalog?integrationId=github-main`,
    allowed(),
  );
  expect(rejected.status).toBe(400);
  expect(reads).toBe(1);
});

test("production composition exposes strict workflow attention reads", async () => {
  const queries: unknown[] = [];
  const harness = await startHarness(databaseFile("workflow-attention"), {
    workflowAttentionActions: {
      list(query) {
        queries.push(query);
        return { items: [] };
      },
    },
  });

  const accepted = await fetch(
    `${harness.base}/api/workflow-attention?workflowId=workflow-1&reason=unknown_effect`,
    allowed(),
  );
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ items: [] });
  expect(queries).toEqual([{ workflowId: "workflow-1", reason: "unknown_effect" }]);

  const rejected = await fetch(`${harness.base}/api/workflow-attention?workfowId=typo`, allowed());
  expect(rejected.status).toBe(400);
  expect(queries).toHaveLength(1);
});

test("production composition resolves context revisions before the workflow namespace", async () => {
  const queries: unknown[] = [];
  const harness = await startHarness(databaseFile("workflow-context-revision"), {
    workflowEvaluationContextRevisionActions: {
      async read(query) {
        queries.push(query);
        return {
          ...query,
          eligible: true,
          contextRevisionId: HEAD_A,
        };
      },
    },
  });

  const response = await fetch(
    `${harness.base}/api/workflows/evaluation-context-revision?hostId=host-1&contextId=context-1`,
    allowed(),
  );

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    hostId: "host-1",
    contextId: "context-1",
    eligible: true,
    contextRevisionId: HEAD_A,
  });
  expect(queries).toEqual([{ hostId: "host-1", contextId: "context-1" }]);
});

test("production composition exposes extraction control routes with the workflow body bound", async () => {
  const calls: unknown[] = [];
  const extraction = { id: "workflow-extraction-1", state: "reserved", generation: 0 };
  const harness = await startHarness(databaseFile("workflow-extraction"), {
    workflowExtraction: {
      actions: {
        reserve(body: unknown, actor: unknown) {
          calls.push({ body, actor });
          return { extraction };
        },
        get: () => ({ extraction }),
      } as never,
      authoring: { start: () => ({}) } as never,
    },
  });
  const body = {
    idempotencyKey: "reserve-1",
    targetWorkflowId: "extracted-workflow",
    authoringContextId: "context-1",
    sourcePlan: {
      included: [{ kind: "session", sessionId: "source-session" }],
      excluded: [],
    },
    directives: { retain: [], omit: [] },
  };

  const response = await fetch(
    `${harness.base}/api/workflow-extractions`,
    allowed({
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-canvas-actor-id": "human-1" },
      body: JSON.stringify(body),
    }),
  );
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ extraction });
  expect(calls).toEqual([{ body, actor: { kind: "human", id: "human-1" } }]);

  const oversized = await fetch(`${harness.base}/api/workflow-extractions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-agent-canvas-host-id": "unknown-host",
      "x-agent-canvas-timestamp": new Date().toISOString(),
      "x-agent-canvas-nonce": "extraction-big",
      "x-agent-canvas-signature": "not-a-signature",
    },
    body: "x".repeat(WORKFLOW_EXTRACTION_REQUEST_BODY_LIMIT_BYTES + 1),
  });
  expect(oversized.status).toBe(413);
});

function allowed(init: RequestInit = {}): RequestInit {
  return { ...init, headers: { origin: ALLOWED_ORIGIN, ...(init.headers ?? {}) } };
}

async function json(response: Response) {
  return (await response.json()) as Record<string, unknown>;
}

type ChunkedResult = { status?: number; body: string; contentLength?: string | number | string[] };

/**
 * POST with explicit writes and no content-length, so node negotiates
 * `Transfer-Encoding: chunked` and the server sees a genuinely streamed body.
 */
function chunkedRequest(
  port: number,
  path: string,
  write: (outbound: ReturnType<typeof httpRequest>) => void,
): Promise<ChunkedResult> {
  return new Promise((resolve) => {
    const outbound = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            body,
            contentLength: outbound.getHeader("content-length"),
          }),
        );
      },
    );
    outbound.on("error", (error) => resolve({ status: undefined, body: error.message }));
    write(outbound);
  });
}

function chunkedPost(port: number, path: string, chunks: number, chunkBytes: number) {
  return chunkedRequest(port, path, (outbound) => {
    const chunk = "x".repeat(chunkBytes);
    for (let index = 0; index < chunks; index += 1) outbound.write(chunk);
    outbound.end();
  });
}

function chunkedPostBody(port: number, path: string, payload: string) {
  return chunkedRequest(port, path, (outbound) => {
    const half = Math.ceil(payload.length / 2);
    outbound.write(payload.slice(0, half));
    outbound.write(payload.slice(half));
    outbound.end();
  });
}

describe("origin and trust enforcement stay authoritative", () => {
  test("an allowed browser origin reads, a disallowed one is refused", async () => {
    const { base } = await startHarness(databaseFile("origin"));

    const ok = await fetch(`${base}/api/workflows/definitions`, allowed());
    expect(ok.status).toBe(200);
    expect((await json(ok)).definitions).toHaveLength(1);

    const refused = await fetch(`${base}/api/workflows/definitions`, {
      headers: { origin: "http://evil.example" },
    });
    expect(refused.status).toBe(403);
    expect(await json(refused)).toMatchObject({ error: "Browser origin is not allowed." });
  });

  test("signed headers from an untrusted host are rejected by production verification", async () => {
    const { base } = await startHarness(databaseFile("untrusted"));
    const response = await fetch(`${base}/api/workflows/runs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-agent-canvas-host-id": "unknown-host",
        "x-agent-canvas-timestamp": new Date().toISOString(),
        "x-agent-canvas-nonce": "nonce-1",
        "x-agent-canvas-signature": "not-a-signature",
      },
      body: JSON.stringify({ subject: SUBJECT, headSha: HEAD_A }),
    });
    expect(response.status).toBe(401);
    expect(String((await json(response)).error)).toMatch(/Untrusted daemon/u);
  });
});

describe("external trigger production composition", () => {
  test("the obsolete provider-specific v7 HTTP namespace is no longer mounted", async () => {
    const { base } = await startHarness(databaseFile("github-trigger-cutover"));
    const response = await fetch(`${base}/api/workflow-triggers/github/github-local/webhook`, {
      method: "POST",
      body: Buffer.from('{"sentinel":"✓"}', "utf8"),
    });
    expect(response.status).toBe(404);
  });
});

describe("workflow body limit", () => {
  test("an oversized declared content-length is refused with 413", async () => {
    const { base } = await startHarness(databaseFile("limit-declared"));
    const body = "x".repeat(WORKFLOW_REQUEST_BODY_LIMIT_BYTES + 1024);
    const response = await fetch(
      `${base}/api/workflows/runs`,
      allowed({ method: "POST", headers: { "content-type": "application/json" }, body }),
    );
    expect(response.status).toBe(413);
    expect(String((await json(response)).error)).toMatch(/exceeds 65536 bytes/u);
  });

  test("a signed workflow POST is bounded before signature verification reads it", async () => {
    const { base } = await startHarness(databaseFile("limit-signed"));
    // Signing headers engage the verifier, which canonicalizes the body with the
    // generic 64MB ceiling. A small signed body reaches verification and is
    // refused as an untrusted host.
    const control = await fetch(`${base}/api/workflows/runs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-agent-canvas-host-id": "unknown-host",
        "x-agent-canvas-timestamp": new Date().toISOString(),
        "x-agent-canvas-nonce": "nonce-small",
        "x-agent-canvas-signature": "not-a-signature",
      },
      body: JSON.stringify({ subject: SUBJECT, headSha: HEAD_A }),
    });
    expect(control.status).toBe(401);

    // The same signed request with an oversized body answers 413, not 401. That
    // ordering is the whole point: if the workflow limit ran only inside the
    // route handler, verification would have read and buffered the body first
    // and this would be a 401 delivered after the allocation it forbids.
    const oversized = await fetch(`${base}/api/workflows/runs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-agent-canvas-host-id": "unknown-host",
        "x-agent-canvas-timestamp": new Date().toISOString(),
        "x-agent-canvas-nonce": "nonce-big",
        "x-agent-canvas-signature": "not-a-signature",
      },
      body: "x".repeat(WORKFLOW_REQUEST_BODY_LIMIT_BYTES + 1),
    });
    expect(oversized.status).toBe(413);
  });

  test("a real chunked upload to the production server is refused with an observable 413", async () => {
    const { base, port } = await startHarness(databaseFile("limit-chunked"));
    // A genuine `Transfer-Encoding: chunked` request with no content-length,
    // driven by node:http.request with explicit writes, against the actual
    // createDaemonHttpServer TCP boundary.
    const result = await chunkedPost(port, "/api/workflows/runs", 64, 16 * 1024);
    expect(result.contentLength).toBeUndefined();
    expect(result.status).toBe(413);
    expect(String(JSON.parse(result.body).error)).toMatch(/exceeds 65536 bytes/u);

    // The boundary is still healthy afterwards.
    const healthy = await fetch(`${base}/api/workflows/definitions`, allowed());
    expect(healthy.status).toBe(200);
  });

  test("an under-limit chunked body still reaches the route with its exact bytes", async () => {
    const { port } = await startHarness(databaseFile("limit-chunked-ok"), {
      ids: ["run-1", "ws-1"],
    });
    // Same chunked transport, under the bound: the drain path must not disturb
    // the body a route (or signature verification) later reads.
    const payload = JSON.stringify({ subject: SUBJECT, headSha: HEAD_A });
    const result = await chunkedPostBody(port, "/api/workflows/runs", payload);
    expect(result.contentLength).toBeUndefined();
    expect(result.status).toBe(201);
    expect(JSON.parse(result.body).run).toMatchObject({ id: "run-1", headSha: HEAD_A });
  });

  test("the limit leaves non-workflow paths alone", async () => {
    let pulled = 0;
    const otherPath = {
      method: "POST",
      headers: {},
      async *[Symbol.asyncIterator]() {
        pulled += 1;
        yield Buffer.from("{}");
      },
    } as unknown as IncomingMessage;
    await enforceWorkflowRequestBodyLimit(otherPath, new URL("http://x/api/backups/export"));
    expect(pulled).toBe(0);
  });
});

describe("manual control over the real server", () => {
  test("create, read, signal, and replay a run end to end", async () => {
    const { base, port } = await startHarness(databaseFile("lifecycle"), {
      ids: ["run-1", "ws-1"],
    });
    expect(port).toBeGreaterThan(0);

    const created = await fetch(
      `${base}/api/workflows/runs`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subject: SUBJECT, headSha: HEAD_A }),
      }),
    );
    expect(created.status).toBe(201);
    const createdBody = await json(created);
    expect(createdBody.run).toMatchObject({ id: "run-1", status: "running", headSha: HEAD_A });
    expect(createdBody.workstream).toMatchObject({ id: "ws-1" });
    expect(createdBody.effects).toHaveLength(1);

    // A duplicate active run for the same subject is a 409 through the server.
    const conflict = await fetch(
      `${base}/api/workflows/runs`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subject: SUBJECT, headSha: HEAD_A, runId: "run-2" }),
      }),
    );
    expect(conflict.status).toBe(409);

    const read = await fetch(`${base}/api/workflows/runs/run-1`, allowed());
    expect(read.status).toBe(200);
    expect((await json(read)).run).toMatchObject({ id: "run-1" });

    const listed = await fetch(`${base}/api/workflows/runs?active=true`, allowed());
    expect(((await json(listed)).runs as unknown[]).length).toBe(1);
    const filteredOut = await fetch(`${base}/api/workflows/runs?active=false`, allowed());
    expect((await json(filteredOut)).runs).toEqual([]);
    const bySubject = await fetch(
      `${base}/api/workflows/runs?subjectKind=pull_request&subjectId=pr-1`,
      allowed(),
    );
    expect(((await json(bySubject)).runs as unknown[]).length).toBe(1);

    const signalled = await fetch(
      `${base}/api/workflows/runs/run-1/signals`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signal: {
            type: "step.succeeded",
            source: "executor",
            sourceEventId: "sync-attempt-1",
            subject: SUBJECT,
            stepId: "sync_pull_request",
            attempt: 1,
            headSha: HEAD_A,
            observedAt: T0,
          },
        }),
      }),
    );
    expect(signalled.status).toBe(201);
    expect(await json(signalled)).toMatchObject({ applied: true, sequence: 1 });

    // Redelivery is a stable 200 with applied:false, not an error.
    const duplicate = await fetch(
      `${base}/api/workflows/runs/run-1/signals`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signal: {
            type: "step.succeeded",
            source: "executor",
            sourceEventId: "sync-attempt-1",
            subject: SUBJECT,
            deliveredBy: "poll",
            stepId: "sync_pull_request",
            attempt: 1,
            headSha: HEAD_A,
            observedAt: T0,
          },
        }),
      }),
    );
    expect(duplicate.status).toBe(200);
    expect(await json(duplicate)).toMatchObject({
      applied: false,
      ignoredReason: "duplicate_delivery",
    });

    const journal = await fetch(`${base}/api/workflows/runs/run-1/signals`, allowed());
    expect(((await json(journal)).signals as unknown[]).length).toBe(1);

    const effects = await fetch(
      `${base}/api/workflows/runs/run-1/effects?status=pending`,
      allowed(),
    );
    expect(((await json(effects)).effects as unknown[]).length).toBeGreaterThan(0);

    const replay = await fetch(`${base}/api/workflows/runs/run-1/replay`, allowed());
    expect(replay.status).toBe(200);
    expect((await json(replay)).audit).toMatchObject({ matches: true, signalCount: 1 });

    const definitions = await fetch(`${base}/api/workflows/definitions`, allowed());
    expect(((await json(definitions)).definitions as unknown[]).length).toBe(1);
    const definition = await fetch(
      `${base}/api/workflows/definitions/pull-request-readiness/1`,
      allowed(),
    );
    expect(definition.status).toBe(200);

    const workstreams = await fetch(`${base}/api/workflows/workstreams`, allowed());
    expect(((await json(workstreams)).workstreams as unknown[]).length).toBe(1);
    const workstream = await fetch(`${base}/api/workflows/workstreams/ws-1`, allowed());
    expect((await json(workstream)).runs).toHaveLength(1);
  });

  test("bad input and unknown resources answer 400 and 404, never 500", async () => {
    const { base } = await startHarness(databaseFile("errors"), { ids: ["run-1", "ws-1"] });
    await fetch(
      `${base}/api/workflows/runs`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subject: SUBJECT, headSha: HEAD_A }),
      }),
    );

    const invalidJson = await fetch(
      `${base}/api/workflows/runs`,
      allowed({ method: "POST", headers: { "content-type": "application/json" }, body: "{oops" }),
    );
    expect(invalidJson.status).toBe(400);
    expect(String((await json(invalidJson)).error)).toMatch(/valid JSON/u);

    const arrayBody = await fetch(
      `${base}/api/workflows/runs`,
      allowed({ method: "POST", headers: { "content-type": "application/json" }, body: "[]" }),
    );
    expect(arrayBody.status).toBe(400);

    const emptyBody = await fetch(
      `${base}/api/workflows/runs`,
      allowed({ method: "POST", headers: { "content-type": "application/json" }, body: "" }),
    );
    expect(emptyBody.status).toBe(400);

    const badSignal = await fetch(
      `${base}/api/workflows/runs/run-1/signals`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ signal: { type: "nope" } }),
      }),
    );
    expect(badSignal.status).toBe(400);

    const badFilter = await fetch(`${base}/api/workflows/runs?active=maybe`, allowed());
    expect(badFilter.status).toBe(400);

    const missingRun = await fetch(`${base}/api/workflows/runs/no-such-run`, allowed());
    expect(missingRun.status).toBe(404);

    const missingWorkstream = await fetch(`${base}/api/workflows/workstreams/nope`, allowed());
    expect(missingWorkstream.status).toBe(404);

    const missingDefinition = await fetch(
      `${base}/api/workflows/definitions/pull-request-readiness/99`,
      allowed(),
    );
    expect(missingDefinition.status).toBe(404);

    // The handler owns its namespace: an unknown subpath does not fall through.
    const unknownRoute = await fetch(`${base}/api/workflows/nonsense`, allowed());
    expect(unknownRoute.status).toBe(404);
    expect(String((await json(unknownRoute)).error)).toMatch(/does not exist|No workflow route/u);
  });

  test("an unrecognized field from a differently-versioned caller does not fail validation (loose fleet-internal policy)", async () => {
    const { base } = await startHarness(databaseFile("loose-validation"), {
      ids: ["run-1", "ws-1"],
    });
    const created = await fetch(
      `${base}/api/workflows/runs`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subject: SUBJECT,
          headSha: HEAD_A,
          fieldFromANewerCaller: "must not be rejected",
        }),
      }),
    );
    expect(created.status).toBe(201);

    const signalled = await fetch(
      `${base}/api/workflows/runs/run-1/signals`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signal: {
            type: "pull_request.head_changed",
            source: "github",
            sourceEventId: "evt-1",
            subject: SUBJECT,
            observedAt: T0,
            headSha: HEAD_B,
            aFieldAddedByANewerDaemon: "tolerated",
          },
        }),
      }),
    );
    expect(signalled.status).toBe(201);
    expect((await json(signalled)).applied).toBe(true);
  });

  test("a read-only host is refused on mutations and still served on reads", async () => {
    const file = databaseFile("denied");
    const writable = await startHarness(file, { ids: ["run-1", "ws-1"] });
    await fetch(
      `${writable.base}/api/workflows/runs`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subject: SUBJECT, headSha: HEAD_A }),
      }),
    );
    await writable.close();
    openHarnesses.pop();

    const readOnly = await startHarness(file, { denyWrites: true });
    const denied = await fetch(
      `${readOnly.base}/api/workflows/runs`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subject: { kind: "pull_request", pullRequestId: "pr-9" },
          headSha: HEAD_B,
        }),
      }),
    );
    expect(denied.status).toBe(403);
    expect(String((await json(denied)).error)).toMatch(/read-only host/u);

    const deniedSignal = await fetch(
      `${readOnly.base}/api/workflows/runs/run-1/signals`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signal: {
            type: "pull_request.head_changed",
            source: "github",
            sourceEventId: HEAD_B,
            subject: SUBJECT,
            headSha: HEAD_B,
            observedAt: T0,
          },
        }),
      }),
    );
    expect(deniedSignal.status).toBe(403);

    // Nothing was written by either refusal.
    expect(readOnly.store.listRuns().map((run) => run.id)).toEqual(["run-1"]);
    expect(readOnly.store.listSignals("run-1")).toEqual([]);
    const stillReadable = await fetch(`${readOnly.base}/api/workflows/runs/run-1`, allowed());
    expect(stillReadable.status).toBe(200);
  });

  test("state survives a server and database restart", async () => {
    const file = databaseFile("restart");
    const first = await startHarness(file, { ids: ["run-1", "ws-1"] });
    await fetch(
      `${first.base}/api/workflows/runs`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subject: SUBJECT, headSha: HEAD_A }),
      }),
    );
    await fetch(
      `${first.base}/api/workflows/runs/run-1/signals`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signal: {
            type: "step.succeeded",
            source: "executor",
            sourceEventId: "sync-attempt-1",
            subject: SUBJECT,
            stepId: "sync_pull_request",
            attempt: 1,
            headSha: HEAD_A,
            observedAt: T0,
          },
        }),
      }),
    );
    const beforeRun = await json(await fetch(`${first.base}/api/workflows/runs/run-1`, allowed()));
    const firstPort = first.port;
    await first.close();
    openHarnesses.pop();

    // A brand-new server instance over the same file, on a different port.
    const second = await startHarness(file);
    expect(second.port).not.toBe(firstPort);
    const afterRun = await json(await fetch(`${second.base}/api/workflows/runs/run-1`, allowed()));
    expect(afterRun).toEqual(beforeRun);

    const journal = await json(
      await fetch(`${second.base}/api/workflows/runs/run-1/signals`, allowed()),
    );
    expect((journal.signals as unknown[]).length).toBe(1);
    const audit = await json(
      await fetch(`${second.base}/api/workflows/runs/run-1/replay`, allowed()),
    );
    expect(audit.audit).toMatchObject({ matches: true, signalCount: 1 });
    // Startup registration on the restarted server did not duplicate anything.
    const definitions = await json(
      await fetch(`${second.base}/api/workflows/definitions`, allowed()),
    );
    expect((definitions.definitions as unknown[]).length).toBe(1);
  });
});

describe("standalone workflow authoring over the real server", () => {
  const executable = {
    documentSchemaVersion: 1,
    title: "HTTP-authored workflow",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "review",
        kind: "decision",
        title: "Review",
        question: "Continue?",
        inputSchema: { type: "object" },
        outcomes: [
          {
            id: "continue",
            label: "Continue",
            response: "approve",
            runOutcome: "continue",
          },
          { id: "stop", label: "Stop", response: "deny", runOutcome: "fail" },
          { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
        ],
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };

  test("creates, atomically mutates, reports authoritative conflicts, and activates", async () => {
    const { base, store } = await startHarness(databaseFile("standalone-authoring"));
    const created = await fetch(
      `${base}/api/workflows`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workflowId: "http-workflow", executable }),
      }),
    );
    expect(created.status).toBe(201);
    expect(await json(created)).toMatchObject({
      workflow: {
        id: "http-workflow",
        createdBy: { kind: "human", id: "control:local-loopback" },
      },
      draft: { revision: 0, layoutRevision: 0 },
    });

    const mutated = await fetch(
      `${base}/api/workflows/http-workflow/draft/mutations`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: 0,
          expectedLayoutRevision: 0,
          clientMutationId: "move-1",
          mutations: [{ type: "move_step", stepId: "review", x: 120, y: 240 }],
        }),
      }),
    );
    expect(mutated.status).toBe(200);
    expect(await json(mutated)).toMatchObject({
      draft: { revision: 0, layoutRevision: 1 },
      previousRevision: 0,
      previousLayoutRevision: 0,
    });
    expect(store.listWorkflowDraftMutations("http-workflow")[0]?.actor).toEqual({
      kind: "human",
      id: "control:local-loopback",
    });

    const conflict = await fetch(
      `${base}/api/workflows/http-workflow/draft/mutations`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: 0,
          expectedLayoutRevision: 0,
          clientMutationId: "stale-1",
          mutations: [{ type: "move_step", stepId: "review", x: 1, y: 2 }],
        }),
      }),
    );
    expect(conflict.status).toBe(409);
    expect(await json(conflict)).toMatchObject({
      code: "draft_conflict",
      details: { currentRevision: 0, currentLayoutRevision: 1 },
    });

    const activated = await fetch(
      `${base}/api/workflows/http-workflow/activate`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision: 0, expectedLayoutRevision: 1 }),
      }),
    );
    expect(activated.status).toBe(200);
    expect(await json(activated)).toMatchObject({
      workflow: { id: "http-workflow", activeVersion: 1 },
      version: { workflowId: "http-workflow", version: 1 },
    });
  });

  test("rejects attempts to forge actor or trusted preflight fields", async () => {
    const { base } = await startHarness(databaseFile("standalone-forgery"));
    const response = await fetch(
      `${base}/api/workflows`,
      allowed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workflowId: "forged",
          executable,
          actor: { kind: "system", id: "forged" },
          preflightIssues: [],
        }),
      }),
    );
    expect(response.status).toBe(400);
    expect(String((await json(response)).error)).toMatch(/unrecognized/i);
  });
});
