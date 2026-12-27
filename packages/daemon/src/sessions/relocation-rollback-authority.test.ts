import { expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  ProviderRuntime,
  SessionRecord,
  SessionRelocationOperation,
} from "@agent-canvas/shared";
import { createRelocationRollbackAuthority } from "./relocation-rollback-authority";
import { createProviderService } from "./provider-runtime/provider-service";

function fixture() {
  const now = "2026-09-21T00:00:00Z";
  const session: SessionRecord = {
    id: "s",
    hostId: "source",
    placement: { ownerHostId: "source", epoch: 4 },
    contextId: "ctx",
    runtimeAdapter: "codex-cli",
    adapterSessionId: "native",
    status: "stopped",
    title: "fixture",
    prompt: "",
    createdAt: now,
    updatedAt: now,
  };
  const operation: SessionRelocationOperation = {
    id: "op",
    idempotencyKey: "key",
    sessionId: "s",
    sourceHostId: "source",
    targetHostId: "target",
    basePlacementEpoch: 4,
    targetPlacementEpoch: 5,
    phase: "rolling_back",
    attempt: 1,
    message: "rolling back",
    createdAt: now,
    updatedAt: now,
  };
  const state = { session: structuredClone(session), operation: structuredClone(operation) };
  const authority = createRelocationRollbackAuthority({
    localHostId: "source",
    getSession: () => state.session,
    getActiveOperation: () => state.operation,
  });
  const context = { session, operation, signal: new AbortController().signal };
  return { state, authority, context };
}

test("rollback authority is one-use, in-process, and revoked when its callback returns", async () => {
  const f = fixture();
  expect(f.authority.consume(f.context.session)).toBe(false);
  expect(() => f.authority.consume(f.context.session, {})).toThrow("stale");
  let escaped: object | undefined;
  await f.authority.run(f.context, (token) => {
    escaped = token;
    expect(f.authority.consume(f.context.session, token)).toBe(true);
    expect(() => f.authority.consume(f.context.session, token)).toThrow("stale");
  });
  expect(() => f.authority.consume(f.context.session, escaped)).toThrow("stale");
  await f.authority.run(f.context, (token) => {
    escaped = token;
  });
  expect(() => f.authority.consume(f.context.session, escaped)).toThrow("stale");
});

for (const update of [
  { id: "other" },
  { sessionId: "other" },
  { attempt: 2 },
  { basePlacementEpoch: 5 },
  { targetPlacementEpoch: 6 },
  { sourceHostId: "other" },
  { targetHostId: "other" },
  { phase: "committing" as const },
  { phase: "failed" as const },
  { updatedAt: "later" },
])
  test(`stale operation authority denied: ${JSON.stringify(update)}`, async () => {
    const f = fixture();
    await f.authority.run(f.context, (token) => {
      Object.assign(f.state.operation, update);
      expect(() => f.authority.consume(f.context.session, token)).toThrow("stale");
    });
    await expect(f.authority.run(f.context, () => {})).rejects.toThrow("stale");
  });

for (const update of [
  { placement: { ownerHostId: "target", epoch: 5 } },
  { placement: { ownerHostId: "source", epoch: 5 } },
  { placement: { ownerHostId: "source", epoch: 4, conflictingOwnerHostIds: ["target"] } },
  { contextId: "different" },
  { runtimeAdapter: "claude-code" as const },
  { adapterSessionId: "new-native" },
])
  test(`changed session ownership or identity denied: ${JSON.stringify(update)}`, async () => {
    const f = fixture();
    await f.authority.run(f.context, (token) => {
      Object.assign(f.state.session, update);
      expect(() => f.authority.consume(f.context.session, token)).toThrow("stale");
    });
  });

test("a trusted caller cannot change the requested context or runtime adapter", async () => {
  const f = fixture();
  for (const update of [{ contextId: "different" }, { runtimeAdapter: "claude-code" as const }])
    await f.authority.run(f.context, (token) => {
      expect(() => f.authority.consume({ ...f.context.session, ...update }, token)).toThrow(
        "stale",
      );
    });
});

test("provider service keeps ordinary starts/sends fenced and restricts rollback authority to empty-input resume", async () => {
  const f = fixture();
  let starts = 0;
  const runtime: ProviderRuntime = {
    instance: {
      id: "p",
      hostId: "source",
      kind: "codex-cli",
      transport: "codex-app-server",
      label: "fixture",
      config: {},
      enabled: true,
      createdAt: "now",
      updatedAt: "now",
    },
    capabilities: () => ({
      interrupt: true,
      structuredApprovals: false,
      modelSelection: false,
      threadRead: false,
      threadRollback: false,
      nativeResume: true,
      terminalSurface: false,
    }),
    startSession: () => {
      starts++;
      return { sessionId: "s", providerInstanceId: "p", status: "starting" };
    },
    resumeSession: () => {
      throw new Error("unused");
    },
    sendTurn: () => {
      throw new Error("must stay fenced");
    },
    interruptTurn: () => {},
    stopSession: () => {},
    respondToApproval: () => ({ status: "not_found" }),
    respondToUserInput: () => {},
    onEvent: () => () => {},
  };
  const service = createProviderService({
    defaultProvider: runtime,
    beforeInput: (session, _context, token) => {
      if (!f.authority.consume(session, token)) throw new Error("relocation input fenced");
    },
  });
  const directory: FilesystemContextRecord = {
    id: "ctx",
    hostId: "source",
    type: "arbitrary_directory",
    path: "/tmp/fixture",
    label: "fixture",
    createdAt: "now",
    lastUsedAt: "now",
  };
  const request = { runtimeAdapter: "codex-cli" as const, prompt: "" };
  expect(() => service.start(f.context.session, directory, request)).toThrow("fenced");
  expect(() => service.followUp(f.context.session, "new prompt")).toThrow("fenced");
  await f.authority.run(f.context, (token) => {
    expect(() =>
      service.start(
        f.context.session,
        directory,
        { ...request, prompt: "new prompt" },
        undefined,
        token,
      ),
    ).toThrow("empty-input");
    service.start(f.context.session, directory, request, undefined, token);
    expect(() => service.followUp(f.context.session, "new prompt")).toThrow("fenced");
  });
  expect(starts).toBe(1);
});
