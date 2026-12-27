import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  SessionRecord,
  SessionRelocationOperation,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { insertProviderInstance } from "./store";
import { RELOCATED_WORKSPACE_CONTEXT_TYPE } from "@agent-canvas/shared";
import type { SessionRelocationAdapterContext } from "./relocation-adapters";
import {
  createRelocationRuntimeRegistry,
  type RelocationTargetRuntime,
} from "./relocation-runtime-registry";

const HOST_ID = "target-host";

const session: SessionRecord = {
  id: "session-1",
  hostId: "source-host",
  placement: { ownerHostId: "source-host", epoch: 4 },
  contextId: "context-1",
  runtimeAdapter: "codex-cli",
  transport: "codex-app-server",
  status: "running",
  title: "Relocate",
  prompt: "continue",
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:00:00.000Z",
};

const operation: SessionRelocationOperation = {
  id: "operation-1",
  idempotencyKey: "request-1",
  sessionId: session.id,
  sourceHostId: "source-host",
  targetHostId: HOST_ID,
  targetWorkspacePath: "/approved/target",
  basePlacementEpoch: 4,
  targetPlacementEpoch: 5,
  phase: "committing",
  message: "activating",
  attempt: 0,
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:00:00.000Z",
};

function context(): SessionRelocationAdapterContext {
  return {
    operation: { ...operation },
    session: { ...session },
    signal: new AbortController().signal,
  };
}

const providerInstance: ProviderInstanceRecord = {
  id: "codex-app-server",
  kind: "codex-cli",
  hostId: HOST_ID,
  label: "Codex",
  transport: "codex-app-server",
  config: {},
  enabled: true,
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:00:00.000Z",
};

const targetContext: FilesystemContextRecord = {
  id: "relocated-context-1",
  hostId: HOST_ID,
  path: "/approved/target",
  type: RELOCATED_WORKSPACE_CONTEXT_TYPE,
  label: "Relocated",
  managedBy: "agent-canvas",
  cleanupPolicy: "retain",
  ownerSessionId: session.id,
  createdAt: "2026-08-21T00:00:00.000Z",
  lastUsedAt: "2026-08-21T00:00:00.000Z",
};

function targetRuntime(): RelocationTargetRuntime {
  return {
    target: { transport: "codex-app-server", providerInstanceId: providerInstance.id },
    instance: providerInstance,
    context: targetContext,
  };
}

function registry(overrides: Partial<Parameters<typeof createRelocationRuntimeRegistry>[0]> = {}) {
  const startCalls: SessionRecord[] = [];
  let stored: SessionRecord | undefined = {
    ...session,
    hostId: HOST_ID,
    placement: { ownerHostId: HOST_ID, epoch: operation.targetPlacementEpoch },
  };
  const created = createRelocationRuntimeRegistry({
    db: new Database(":memory:"),
    hostId: HOST_ID,
    now: () => "2026-08-21T00:00:00.000Z",
    stableId: (seed) => `stable:${seed}`,
    listContexts: () => [],
    isSupportedProviderInstance: () => true,
    getStoredSession: () => stored,
    liveTerminalSessions: new Map(),
    updateSessionAdapterSessionId: (sessionId, adapterSessionId) => {
      stored = stored && { ...stored, id: sessionId, adapterSessionId };
    },
    waitForAdapterSessionId: async () => {
      throw new Error("waitForAdapterSessionId should not be reached in this test");
    },
    providerService: {
      start: (targetSession) => {
        startCalls.push(targetSession);
        return {
          sessionId: targetSession.id,
          providerInstanceId: providerInstance.id,
          status: "running",
        };
      },
      resume: (targetSession) => {
        startCalls.push(targetSession);
        return {
          sessionId: targetSession.id,
          providerInstanceId: providerInstance.id,
          status: "running",
        };
      },
    },
    ...overrides,
  });
  return { ...created, startCalls };
}

describe("createRelocationRuntimeRegistry", () => {
  test("setTargetRuntime and getTargetRuntime share one instance-level store", () => {
    const r = registry();
    expect(r.getTargetRuntime(operation.id)).toBeUndefined();

    const runtime = targetRuntime();
    r.setTargetRuntime(operation.id, runtime);

    // Read back through the raw accessor...
    expect(r.getTargetRuntime(operation.id)).toBe(runtime);
    // ...AND through the throwing accessor used internally by the other functions
    // (endpointRelocationContext/endpointRelocationInstance/activateRelocatedProvider) —
    // both must see the same write, proving the Map lives at factory-call scope,
    // not re-created per exposed function (risk row 9).
    expect(r.targetRelocationRuntime(context())).toBe(runtime);
  });

  test("a second registry instance does not share state with the first", () => {
    const a = registry();
    const b = registry();
    a.setTargetRuntime(operation.id, targetRuntime());
    expect(a.getTargetRuntime(operation.id)).toBeDefined();
    expect(b.getTargetRuntime(operation.id)).toBeUndefined();
  });

  test("activateRelocatedProvider's runtime-started flag is visible via hasRuntimeStarted on the same instance", async () => {
    const r = registry();
    r.setTargetRuntime(operation.id, targetRuntime());
    expect(r.hasRuntimeStarted(operation.id)).toBe(false);

    const adapterSessionId = await r.activateRelocatedProvider(context(), "hello", "adapter-1");

    expect(adapterSessionId).toBe("adapter-1");
    expect(r.startCalls).toHaveLength(1);
    // The Set mutated inside activateRelocatedProvider is the SAME Set read by
    // hasRuntimeStarted — a per-call-scoped Set would leave this false.
    expect(r.hasRuntimeStarted(operation.id)).toBe(true);

    // A second activation for the same operation short-circuits instead of
    // starting the provider again, because relocationRuntimeStarted persisted.
    const again = await r.activateRelocatedProvider(context(), "hello", "adapter-1");
    expect(again).toBe("adapter-1");
    expect(r.startCalls).toHaveLength(1);
  });
});

test("uncertain native readiness is retried against the same launched process", async () => {
  let ready = false,
    checks = 0,
    preparations = 0;
  const r = registry({
    prepareRuntime: async () => {
      preparations++;
    },
    awaitNativeReadiness: async () => {
      checks++;
      if (!ready) throw new Error("Native readiness unconfirmed");
    },
  });
  r.setTargetRuntime(operation.id, targetRuntime());
  await expect(r.activateRelocatedProvider(context(), "", "native-1")).rejects.toThrow(
    "unconfirmed",
  );
  expect(r.hasRuntimeStarted(operation.id)).toBe(true);
  expect(r.startCalls).toHaveLength(1);
  ready = true;
  expect(await r.activateRelocatedProvider(context(), "", "native-1")).toBe("native-1");
  expect(r.startCalls).toHaveLength(1);
  expect(checks).toBe(2);
  expect(preparations).toBe(1);
});

test("a target-local PTY remains the preferred transport when the source profile ID is absent", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  insertProviderInstance(db, providerInstance);
  insertProviderInstance(db, { ...providerInstance, id: "codex-terminal", transport: "codex-pty" });
  const r = registry({ db });
  try {
    expect(
      r.resolveRelocationTarget(
        { transport: "codex-pty", providerInstanceId: "source-terminal" },
        session,
      ),
    ).toMatchObject({ transport: "codex-pty", providerInstanceId: "codex-terminal" });
  } finally {
    db.close();
  }
});
