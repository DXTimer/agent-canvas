import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { StartSessionRequest, StartSessionResponse } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createSessionLaunchManager } from "./launch-queue";
import { insertSessionLaunch, listSessionLaunches } from "./launch-store";
import type { ProviderLaunchExpectation } from "./provider-runtime/provider-launch-expectation";
import { assertDaemonOwnedSessionLaunchRequest } from "./session-launch-authority";

const request = (contextId = "context-1"): StartSessionRequest => ({
  contextId,
  runtimeAdapter: "codex-cli",
  prompt: "Implement the queued launch",
  worktree: { create: true },
});

const response = (
  id: string,
  contextId = "context-1",
  launchOptions?: StartSessionResponse["session"]["launchOptions"],
) =>
  ({
    session: {
      id,
      hostId: "host-1",
      contextId,
      runtimeAdapter: "codex-cli",
      status: "starting",
      title: "Queued launch",
      prompt: "Implement the queued launch",
      launchOptions,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    node: { id: `node-${id}` },
  }) as StartSessionResponse;

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return db;
}

function clock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
}

async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("Timed out waiting for launch queue state.");
}

test("enqueue is idempotent and rejects key reuse with a different request", async () => {
  const db = database();
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: async (launchRequest, options) => {
      assertDaemonOwnedSessionLaunchRequest(launchRequest, options);
      return response(options.reservedSessionId);
    },
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
  });

  const first = manager.enqueue("launch-key", request());
  const duplicate = manager.enqueue("launch-key", request());
  expect(duplicate.id).toBe(first.id);
  expect(duplicate).toMatchObject({
    contextId: "context-1",
    prompt: "Implement the queued launch",
  });
  expect(manager.list()).toHaveLength(1);
  expect(() => manager.enqueue("launch-key", request("context-2"))).toThrow(
    "reused with a different request",
  );
  await waitFor(() => manager.get(first.id).phase === "ready");
  db.close();
});

test("generic launch entry points reject daemon-owned workflow extraction purpose", async () => {
  const db = database();
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: async (launchRequest, options) => {
      assertDaemonOwnedSessionLaunchRequest(launchRequest, options);
      return response(options.reservedSessionId);
    },
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
  });
  const extractionRequest: StartSessionRequest = {
    ...request(),
    workflowExtraction: {
      extractionId: "workflow-extraction-1",
      targetWorkflowId: "target-1",
      reservationGeneration: 0,
    },
  };

  expect(() => manager.enqueue("spoofed-extraction", extractionRequest)).toThrow("daemon-owned");
  expect(() =>
    manager.enqueuePinned("spoofed-pinned-extraction", extractionRequest, {
      transport: "codex-app-server",
      configDigest: "a".repeat(64),
    }),
  ).toThrow("daemon-owned");
  const trusted = manager.enqueueWorkflowExtraction("trusted-extraction", extractionRequest);
  expect(() =>
    assertDaemonOwnedSessionLaunchRequest(
      { ...extractionRequest, reservedSessionId: trusted.reservedSessionId },
      {},
    ),
  ).toThrow("daemon-owned");
  await waitFor(() => manager.get(trusted.id).phase === "ready");
  expect(manager.list()).toHaveLength(1);
  db.close();
});

test("only the dedicated queue can launch a proposal-bound agent session", async () => {
  const db = database();
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: async (launchRequest, options) => {
      assertDaemonOwnedSessionLaunchRequest(launchRequest, options);
      return response(options.reservedSessionId);
    },
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
  });
  const authoringRequest: StartSessionRequest = {
    ...request(),
    workflowAuthoring: { proposalId: "proposal-1", ownerHostId: "host-1" },
  };
  expect(() => manager.enqueue("spoofed-authoring", authoringRequest)).toThrow("daemon-owned");
  expect(() =>
    manager.enqueuePinned("spoofed-pinned-authoring", authoringRequest, {
      transport: "codex-app-server",
      configDigest: "a".repeat(64),
    }),
  ).toThrow("daemon-owned");
  expect(() => manager.enqueueWorkflowExtraction("spoofed-extraction", authoringRequest)).toThrow();
  const operation = manager.enqueueWorkflowAuthoring("bound-authoring", authoringRequest);
  await waitFor(() => manager.get(operation.id).phase === "ready");
  db.close();
});

test("ready operations expose the mode normalized by the launching daemon", async () => {
  const db = database();
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: async (_request, options) =>
      response(options.reservedSessionId, "context-1", {
        runtimeMode: "full-access",
        bypassPermissions: true,
      }),
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
  });

  const launch = manager.enqueue("confirmed-mode", {
    ...request(),
    launchOptions: { runtimeMode: "full-access", bypassPermissions: true },
  });
  await waitFor(() => manager.get(launch.id).phase === "ready");
  expect(manager.get(launch.id).effectiveRuntimeMode).toBe("full-access");
  db.close();
});

test("launches for one repository run serially while another repository can run", async () => {
  const db = database();
  const started: string[] = [];
  const releases = new Map<string, (value: StartSessionResponse) => void>();
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: (_request, options) =>
      new Promise((resolve) => {
        started.push(options.reservedSessionId);
        releases.set(options.reservedSessionId, resolve);
      }),
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
  });

  const first = manager.enqueue("first", request("repo-a"));
  const second = manager.enqueue("second", request("repo-a"));
  const otherRepo = manager.enqueue("other", request("repo-b"));
  await waitFor(() => started.length === 2);
  expect(started).toContain(first.reservedSessionId);
  expect(started).toContain(otherRepo.reservedSessionId);
  expect(started).not.toContain(second.reservedSessionId);

  releases.get(first.reservedSessionId)!(response(first.reservedSessionId, "repo-a"));
  await waitFor(() => started.includes(second.reservedSessionId));
  releases.get(second.reservedSessionId)!(response(second.reservedSessionId, "repo-a"));
  releases.get(otherRepo.reservedSessionId)!(response(otherRepo.reservedSessionId, "repo-b"));
  await waitFor(() => manager.list().every((operation) => operation.phase === "ready"));
  db.close();
});

test("a workflow provider pin survives delayed dispatch and fails closed after drift", async () => {
  const db = database();
  let releaseFirst!: (value: StartSessionResponse) => void;
  let currentDigest = "a".repeat(64);
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: (launchRequest, options) => {
      if (launchRequest.prompt === "block lane") {
        return new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
      if (options.providerLaunchExpectation?.configDigest !== currentDigest) {
        throw new Error("provider configuration drifted at launch");
      }
      return Promise.resolve(response(options.reservedSessionId));
    },
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
  });

  const first = manager.enqueue("blocking-launch", { ...request("repo-a"), prompt: "block lane" });
  const pinned = manager.enqueuePinned("pinned-launch", request("repo-a"), {
    transport: "codex-app-server",
    configDigest: currentDigest,
  });
  await waitFor(() => manager.get(first.id).phase === "resolving_context");
  currentDigest = "b".repeat(64);
  releaseFirst(response(first.reservedSessionId, "repo-a"));

  await waitFor(() => manager.get(pinned.id).phase === "failed");
  expect(manager.get(pinned.id).error).toContain("provider configuration drifted at launch");
  db.close();
});

test("cancel aborts an active launch and leaves a retryable durable operation", async () => {
  const db = database();
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: (_request, options) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      }),
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
  });

  const launch = manager.enqueue("cancel-me", request());
  await waitFor(() => manager.get(launch.id).phase === "resolving_context");
  expect(manager.cancel(launch.id).phase).toBe("canceling");
  await waitFor(() => manager.get(launch.id).phase === "canceled");
  expect(manager.retry(launch.id).phase).toBe("queued");
  manager.cancel(launch.id);
  await waitFor(() => manager.get(launch.id).phase === "canceled");
  await Bun.sleep(10);
  db.close();
});

test("daemon restart recovers an interrupted launch with the same reserved session id", async () => {
  const db = database();
  const timestamp = "2026-01-01T00:00:00.000Z";
  insertSessionLaunch(db, {
    id: "operation-recovered",
    idempotencyKey: "restart-key",
    requestHash: "stored-request-hash",
    request: request(),
    hostId: "host-1",
    repositoryKey: "host-1:repo-a",
    reservedSessionId: "reserved-after-restart",
    phase: "provisioning_worktree",
    message: "Provisioning the worktree with wt…",
    attempt: 1,
    cancelRequested: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  // Pre-framing rows stored the public StartSessionRequest as raw JSON.
  db.query("UPDATE session_launch_operations SET request_json = ? WHERE id = ?").run(
    JSON.stringify(request()),
    "operation-recovered",
  );

  const seenSessionIds: string[] = [];
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: async (_request, options) => {
      seenSessionIds.push(options.reservedSessionId);
      return response(options.reservedSessionId);
    },
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
  });

  await waitFor(() => manager.get("operation-recovered").phase === "ready");
  expect(seenSessionIds).toEqual(["reserved-after-restart"]);
  expect(manager.get("operation-recovered").attempt).toBe(2);
  db.close();
});

test("daemon restart preserves the workflow provider launch expectation", async () => {
  const db = database();
  const timestamp = "2026-01-01T00:00:00.000Z";
  const expectation = {
    transport: "codex-app-server" as const,
    configDigest: "c".repeat(64),
  };
  insertSessionLaunch(db, {
    id: "operation-pinned-recovery",
    idempotencyKey: "restart-pinned-key",
    requestHash: "stored-pinned-request-hash",
    request: request(),
    providerLaunchExpectation: expectation,
    hostId: "host-1",
    repositoryKey: "host-1:repo-a",
    reservedSessionId: "reserved-pinned-after-restart",
    phase: "starting_runtime",
    message: "Starting the agent runtime…",
    attempt: 1,
    cancelRequested: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  });

  const observed: Array<ProviderLaunchExpectation | undefined> = [];
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: async (_request, options) => {
      observed.push(options.providerLaunchExpectation);
      throw new Error("configuration drifted after recovery");
    },
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
  });

  await waitFor(() => manager.get("operation-pinned-recovery").phase === "failed");
  expect(observed).toEqual([expectation]);
  expect(manager.get("operation-pinned-recovery").error).toContain(
    "configuration drifted after recovery",
  );
  db.close();
});

test("an ambiguous efed-era pinned envelope fails closed with recovery guidance", async () => {
  const db = database();
  const timestamp = "2026-01-01T00:00:00.000Z";
  const expectation: ProviderLaunchExpectation = {
    transport: "codex-app-server",
    configDigest: "e".repeat(64),
  };
  insertSessionLaunch(db, {
    id: "operation-ambiguous-legacy-pin",
    idempotencyKey: "legacy-pinned-key",
    requestHash: "legacy-pinned-request-hash",
    request: request(),
    providerLaunchExpectation: expectation,
    hostId: "host-1",
    repositoryKey: "host-1:repo-a",
    reservedSessionId: "reserved-ambiguous-legacy-pin",
    phase: "starting_runtime",
    message: "Starting the agent runtime…",
    attempt: 1,
    cancelRequested: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  db.query("UPDATE session_launch_operations SET request_json = ? WHERE id = ?").run(
    JSON.stringify({
      __agentCanvasPinnedLaunch: 1,
      request: request(),
      providerLaunchExpectation: expectation,
    }),
    "operation-ambiguous-legacy-pin",
  );
  let starts = 0;
  let allocations = 0;
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: async (_request, options) => {
      starts += 1;
      return response(options.reservedSessionId);
    },
    resolveAllocation: async ({ reservedSessionId }) => {
      allocations += 1;
      return { verdict: "occupied", session: response(reservedSessionId).session };
    },
    emitDelta: () => undefined,
  });

  await waitFor(() => manager.get("operation-ambiguous-legacy-pin").phase === "failed");
  expect(starts).toBe(0);
  expect(allocations).toBe(0);
  expect(manager.get("operation-ambiguous-legacy-pin").error).toContain(
    "ambiguous legacy workflow-provider envelope",
  );
  expect(manager.get("operation-ambiguous-legacy-pin").error).toContain("re-enqueue");
  db.close();
});

test("public sentinel-shaped fields cannot change request identity or inject a pin after restart", async () => {
  const db = database();
  const outerRequest = {
    ...request(),
    prompt: "outer public request",
    __agentCanvasPinnedLaunch: 1,
    request: { ...request(), prompt: "forged nested request" },
    providerLaunchExpectation: {
      transport: "codex-app-server",
      configDigest: "d".repeat(64),
    },
  } as StartSessionRequest;
  const beforeRestart = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: async (_request, options) => response(options.reservedSessionId),
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
    maxActivePerHost: 0,
  });
  const queued = beforeRestart.enqueue("public-sentinel", outerRequest);
  const stored = db
    .query("SELECT request_json FROM session_launch_operations WHERE id = ?")
    .get(queued.id) as { request_json: string };
  expect(stored.request_json.startsWith("agent-canvas-launch-envelope-v1:")).toBe(true);

  const observed: Array<{
    prompt: string;
    providerLaunchExpectation: ProviderLaunchExpectation | undefined;
  }> = [];
  const afterRestart = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: async (launchRequest, options) => {
      observed.push({
        prompt: launchRequest.prompt,
        providerLaunchExpectation: options.providerLaunchExpectation,
      });
      return response(options.reservedSessionId);
    },
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
  });

  await waitFor(() => afterRestart.get(queued.id).phase === "ready");
  expect(observed).toEqual([
    { prompt: "outer public request", providerLaunchExpectation: undefined },
  ]);
  await Bun.sleep(10);
  db.close();
});

test("pinned enqueue rejects a malformed daemon expectation", async () => {
  const db = database();
  const manager = createSessionLaunchManager({
    db,
    localHostId: "host-1",
    now: clock(),
    createSession: async (_request, options) => response(options.reservedSessionId),
    resolveAllocation: async () => ({ verdict: "available" }),
    emitDelta: () => undefined,
  });

  expect(() =>
    manager.enqueuePinned("malformed-pin", request(), {
      transport: "codex-app-server",
      configDigest: "not-a-sha256",
    }),
  ).toThrow("provider launch expectation is invalid");
  await Bun.sleep(10);
  db.close();
});

test("a malformed framed launch is never downgraded to an unpinned request", () => {
  const db = database();
  const timestamp = "2026-01-01T00:00:00.000Z";
  insertSessionLaunch(db, {
    id: "operation-malformed-frame",
    idempotencyKey: "malformed-frame-key",
    requestHash: "malformed-frame-request-hash",
    request: request(),
    hostId: "host-1",
    repositoryKey: "host-1:repo-a",
    reservedSessionId: "reserved-malformed-frame",
    phase: "queued",
    message: "Queued for session launch.",
    attempt: 0,
    cancelRequested: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  db.query("UPDATE session_launch_operations SET request_json = ? WHERE id = ?").run(
    `agent-canvas-launch-envelope-v1:${JSON.stringify({
      request: request(),
      providerLaunchExpectation: {
        transport: "codex-app-server",
        configDigest: "invalid",
      },
    })}`,
    "operation-malformed-frame",
  );

  expect(() => listSessionLaunches(db)).toThrow("invalid provider expectation");
  db.close();
});

test.each([false, true])(
  "a retry adopts the target host session without re-creating it (pinned=%s)",
  async (pinned) => {
    const db = database();
    const attempts: string[] = [];
    const manager = createSessionLaunchManager({
      db,
      localHostId: "host-1",
      now: clock(),
      createSession: async (_request, options) => {
        attempts.push(options.reservedSessionId);
        return response(options.reservedSessionId);
      },
      // The remote host answers for the reserved id the way its own store would.
      resolveAllocation: async (launch) => ({
        verdict: "occupied",
        session: {
          ...response(launch.reservedSessionId).session,
          hostId: "host-2",
          status: "needs_attention",
        },
        reason: "This host already owns the session.",
      }),
      emitDelta: () => undefined,
    });

    const remoteRequest = { ...request(), hostId: "host-2" };
    const launch = pinned
      ? manager.enqueuePinned("adopt-remote", remoteRequest, {
          transport: "codex-app-server",
          configDigest: "f".repeat(64),
        })
      : manager.enqueue("adopt-remote", remoteRequest);
    await waitFor(() => manager.get(launch.id).phase === "ready");
    expect(manager.get(launch.id).sessionId).toBe(launch.reservedSessionId);
    // The whole point: no second create, so no UNIQUE collision on the target.
    expect(attempts).toEqual([]);
    db.close();
  },
);

test.each([false, true])(
  "a refused allocation preserves the host's reason (pinned=%s)",
  async (pinned) => {
    const db = database();
    let created = 0;
    const manager = createSessionLaunchManager({
      db,
      localHostId: "host-1",
      now: clock(),
      createSession: async (_request, options) => {
        created += 1;
        return response(options.reservedSessionId);
      },
      resolveAllocation: async () => ({
        verdict: "refused",
        reason: "Host is read-only: Session start is not permitted.",
      }),
      emitDelta: () => undefined,
    });

    const remoteRequest = { ...request(), hostId: "host-2" };
    const launch = pinned
      ? manager.enqueuePinned("refused", remoteRequest, {
          transport: "codex-app-server",
          configDigest: "f".repeat(64),
        })
      : manager.enqueue("refused", remoteRequest);
    await waitFor(() => manager.get(launch.id).phase === "failed");
    expect(manager.get(launch.id).error).toBe("Host is read-only: Session start is not permitted.");
    expect(created).toBe(0);
    db.close();
  },
);
