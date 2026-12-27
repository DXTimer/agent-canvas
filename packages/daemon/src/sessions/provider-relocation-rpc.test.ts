import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  HostRecord,
  SessionRecord,
  SessionRelocationOperation,
} from "@agent-canvas/shared";
import type {
  SessionCheckpointRelocator,
  SessionRelocationAdapterContext,
} from "./relocation-adapters";
import {
  createRemoteSessionCheckpointRelocator,
  createProviderRelocationTargetService,
} from "./provider-relocation-rpc";

const host: HostRecord = {
  id: "target-host",
  name: "Target",
  address: "http://target.example:4127",
  daemonVersion: "test",
  capabilities: [],
  lastSeen: "2026-08-21T00:00:00.000Z",
  status: "online",
  pairing: {
    state: "paired",
    address: "http://target.example:4127",
    lastSeen: "2026-08-21T00:00:00.000Z",
    pairedAt: "2026-08-21T00:00:00.000Z",
  },
};

const session: SessionRecord = {
  id: "session-1",
  hostId: "source-host",
  placement: { ownerHostId: "source-host", epoch: 4 },
  contextId: "context-1",
  runtimeAdapter: "codex-cli",
  transport: "codex-app-server",
  runtimeAttachment: {
    state: "attached",
    backend: "host-local-socket",
    recoverable: true,
  },
  status: "running",
  title: "Relocate",
  prompt: "continue",
  adapterSessionId: "thread-1",
  contextSnapshot: {
    contextId: "context-1",
    label: "Source workspace",
    path: "/Users/source/private/workspace",
    type: "repo_main",
    repoRoot: "/Users/source/private/workspace",
    repoRemote: "https://example.test/repository.git",
    branch: "main",
  },
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:00:00.000Z",
};

const operation: SessionRelocationOperation = {
  id: "operation-1",
  idempotencyKey: "request-1",
  sessionId: session.id,
  sourceHostId: "source-host",
  targetHostId: host.id,
  targetWorkspacePath: "/approved/target",
  basePlacementEpoch: 4,
  targetPlacementEpoch: 5,
  phase: "preflight",
  message: "preflight",
  attempt: 0,
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:00:00.000Z",
};

function adapter(): SessionCheckpointRelocator {
  return {
    preflight: async () => undefined,
    quiesce: async () => undefined,
    snapshot: async () => ({ checkpointRef: "checkpoint", continuityMode: "exact" }),
    importCheckpoint: async () => ({ importRef: "import" }),
    validate: async () => undefined,
    activateTarget: async () => undefined,
    rollbackTarget: async () => undefined,
    resumeSource: async () => undefined,
    cleanupSource: async () => undefined,
  };
}

function context(): SessionRelocationAdapterContext {
  return {
    operation: { ...operation },
    session: { ...session },
    signal: new AbortController().signal,
  };
}

test("provider RPC retries transient failures with a fresh signed request envelope", async () => {
  const requests: RequestInit[] = [];
  const relocator = createRemoteSessionCheckpointRelocator({
    local: adapter(),
    listHosts: () => [host],
    fetchSignedJson: async (_host, _url, _timeout, init) => {
      requests.push(init ?? {});
      if (requests.length === 1) throw new Error("503 Service Unavailable");
      return { ready: true, target: { transport: "codex-app-server" } } as never;
    },
    targetFor: () => ({
      transport: "codex-app-server",
      providerInstanceId: "codex-app-server",
    }),
    targetWorkspacePathFor: () => "/approved/target",
    sourceContextFor: () =>
      ({
        id: "context-1",
        hostId: "source-host",
        path: "/Users/source/private/workspace",
        type: "repo_main",
        label: "Source workspace",
        managedBy: "user",
        createdAt: "2026-08-21T00:00:00.000Z",
        lastUsedAt: "2026-08-21T00:00:00.000Z",
      }) satisfies FilesystemContextRecord,
    retryDelayMs: 1,
  });

  await relocator.preflight(context());
  expect(requests).toHaveLength(2);
  const first = JSON.parse(String(requests[0]?.body)) as Record<string, unknown>;
  expect(first).toMatchObject({ targetWorkspacePath: "/approved/target" });
  expect(first.session).not.toHaveProperty("runtimeAttachment");
  expect(first.session).not.toHaveProperty("transport");
  expect(first.session).toMatchObject({
    contextSnapshot: {
      path: "/approved/target",
      repoRoot: "/approved/target",
      repoRemote: "https://example.test/repository.git",
      workspaceCopies: [
        expect.objectContaining({
          contextId: "context-1",
          hostId: "source-host",
          path: "/Users/source/private/workspace",
          managedBy: "user",
        }),
      ],
    },
  });
});

test("provider RPC does not retry a deterministic signed-request rejection", async () => {
  let calls = 0;
  const relocator = createRemoteSessionCheckpointRelocator({
    local: adapter(),
    listHosts: () => [host],
    fetchSignedJson: async () => {
      calls += 1;
      throw new Error("409 Conflict");
    },
    targetFor: () => ({ transport: "codex-app-server" }),
    targetWorkspacePathFor: () => "/approved/target",
    retryDelayMs: 1,
  });

  await expect(relocator.preflight(context())).rejects.toThrow("409 Conflict");
  expect(calls).toBe(1);
});

test("structured relocation refuses old target capability before local preflight or stop", async () => {
  let preflights = 0;
  const local = adapter();
  local.preflight = async () => {
    preflights++;
  };
  const relocator = createRemoteSessionCheckpointRelocator({
    local,
    listHosts: () => [host],
    fetchSignedJson: async () => {
      throw new Error("must not send");
    },
    targetFor: () => ({ transport: "codex-app-server" }),
    targetWorkspacePathFor: () => "/approved/target",
    conversation: {
      cleanupSource: async () => {},
      required: () => true,
      preflight: async () => {},
      exportSidecar: async () => {
        throw new Error("must not export");
      },
    },
  });
  await expect(relocator.preflight(context())).rejects.toThrow("Upgrade");
  expect(preflights).toBe(0);
});

test("advertisement alone cannot substitute for target sidecar preflight handshake", async () => {
  const relocator = createRemoteSessionCheckpointRelocator({
    local: adapter(),
    listHosts: () => [
      {
        ...host,
        capabilities: [
          { id: "coding.conversation-relocation.v1", label: "Sidecar", available: true },
        ],
      },
    ],
    fetchSignedJson: async () =>
      ({ ready: true, target: { transport: "codex-app-server" } }) as never,
    targetFor: () => ({ transport: "codex-app-server" }),
    targetWorkspacePathFor: () => "/approved/target",
    conversation: {
      cleanupSource: async () => {},
      required: () => true,
      preflight: async () => {},
      exportSidecar: async () => {
        throw new Error("must not export");
      },
    },
  });
  await expect(relocator.preflight(context())).rejects.toThrow("did not confirm");
});

test("target profile configuration is pinned before binding and reservations survive daemon recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-relocation-profile-fence-"));
  let fingerprint = "original-config";
  const make = () =>
    createProviderRelocationTargetService({
      localHostId: host.id,
      root,
      now: () => "now",
      adapterFor: () => adapter(),
      resolveTarget: (target) => target,
      assertTargetPathApproved: () => {},
      workspaceStatus: async () => undefined,
      registerRuntime: () => {},
      prepareOwnership: () => {},
      finalizeOwnership: () => {},
      targetFingerprint: () => fingerprint,
    });
  const { runtimeAttachment: _attachment, ...portable } = session;
  const request = {
    operation: { ...operation },
    session: portable,
    target: { transport: "codex-app-server" as const, providerInstanceId: "target-profile" },
    targetWorkspacePath: join(root, "workspace"),
  };
  try {
    const first = make();
    await first.preflight(request, "source-host");
    expect(first.isProviderReserved("target-profile")).toBe(true);
    const reopened = make();
    await reopened.recoverReservations();
    expect(reopened.isProviderReserved("target-profile")).toBe(true);
    fingerprint = "different-account-home";
    await expect(
      reopened.stage(
        { ...request, operation: { ...operation, phase: "importing" }, checkpoint: {} as never },
        "source-host",
      ),
    ).rejects.toThrow("configuration changed");
    fingerprint = "original-config";
    await reopened.rollback(
      { ...request, operation: { ...operation, phase: "rolling_back" } },
      "source-host",
    );
    expect(reopened.isProviderReserved("target-profile")).toBe(false);
    fingerprint = "new-config-after-rollback";
    await reopened.preflight(request, "source-host");
    expect(reopened.isProviderReserved("target-profile")).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
