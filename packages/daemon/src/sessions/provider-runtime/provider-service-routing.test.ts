import { describe, expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  ProviderCapabilities,
  ProviderInstanceRecord,
  ProviderRuntime,
  ProviderSessionBinding,
  ProviderTransport,
  RuntimeAdapter,
  RuntimeEvent,
  SessionRecord,
  StartSessionInput,
} from "@agent-canvas/shared";
import { createProviderService, type ProviderBindingStore } from "./provider-service";
import { providerInstanceConfigDigest } from "./provider-launch-expectation";

const CAPS: ProviderCapabilities = {
  interrupt: false,
  structuredApprovals: false,
  modelSelection: false,
  threadRead: false,
  threadRollback: false,
  nativeResume: false,
  terminalSurface: false,
};

/** A minimal ProviderRuntime that records which of its ops were invoked. */
function fakeProvider(instanceId: string, kind: RuntimeAdapter, transport?: ProviderTransport) {
  const instance: ProviderInstanceRecord = {
    id: instanceId,
    kind,
    hostId: "host-1",
    label: instanceId,
    transport: transport ?? (kind === "claude-code" ? "claude-pty" : "codex-pty"),
    config: {},
    enabled: true,
    createdAt: "2026-07-04T00:00:00.000Z",
    updatedAt: "2026-07-04T00:00:00.000Z",
  };
  const startedSessions: string[] = [];
  const resumedSessions: string[] = [];
  const provider: ProviderRuntime = {
    instance,
    capabilities: () => CAPS,
    startSession: (input: StartSessionInput): ProviderSessionBinding => {
      startedSessions.push(input.session.id);
      return {
        sessionId: input.session.id,
        providerInstanceId: instanceId,
        status: "starting",
      };
    },
    resumeSession: (input) => {
      resumedSessions.push(input.session.id);
      return {
        sessionId: input.session.id,
        providerInstanceId: instanceId,
        status: "starting",
      };
    },
    sendTurn: () => {},
    interruptTurn: () => {},
    respondToApproval: () => ({ status: "not_found" }),
    respondToUserInput: () => {},
    stopSession: () => {},
    onEvent: (_cb: (event: RuntimeEvent) => void) => () => {},
  };
  return { provider, startedSessions, resumedSessions };
}

function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "session-x",
    hostId: "host-1",
    contextId: "ctx-1",
    runtimeAdapter: "claude-code",
    status: "created",
    title: "t",
    prompt: "p",
    createdAt: "2026-07-04T00:00:00.000Z",
    updatedAt: "2026-07-04T00:00:00.000Z",
    ...overrides,
  };
}

function contextRecord(): FilesystemContextRecord {
  return {
    id: "ctx-1",
    hostId: "host-1",
    path: "/tmp/ctx-1",
    type: "arbitrary_directory",
    label: "ctx-1",
    createdAt: "2026-07-04T00:00:00.000Z",
    lastUsedAt: "2026-07-04T00:00:00.000Z",
  };
}

/** An in-memory binding store to observe persistence side effects. */
function memoryBindingStore(initial: ProviderSessionBinding[] = []) {
  const rows = new Map<string, ProviderSessionBinding>(initial.map((b) => [b.sessionId, b]));
  const store: ProviderBindingStore = {
    load: () => [...rows.values()],
    save: (binding) => {
      rows.set(binding.sessionId, binding);
    },
    updateStatus: (sessionId, status) => {
      const existing = rows.get(sessionId);
      if (existing) rows.set(sessionId, { ...existing, status });
    },
    remove: (sessionId) => {
      rows.delete(sessionId);
    },
  };
  return { store, rows };
}

describe("ProviderService — routing by provider instance", () => {
  test("a missing bound profile never falls back to a registered adapter or default account", () => {
    const base = fakeProvider("claude-code", "claude-code");
    const { store } = memoryBindingStore([
      {
        sessionId: "missing-profile",
        providerInstanceId: "deleted-claude-profile",
        status: "stopped",
      },
    ]);
    const service = createProviderService({
      defaultProvider: base.provider,
      providers: { "claude-code": base.provider },
      bindingStore: store,
    });
    expect(() => service.providerFor(session({ id: "missing-profile" }))).toThrow("unavailable");
    expect(base.startedSessions).toEqual([]);
  });

  test("routes pre-launch identity synthesis through the selected provider instance", async () => {
    const defaultProvider = fakeProvider("claude-code", "claude-code");
    const selected = fakeProvider("claude-sdk", "claude-code", "claude-sdk");
    const prompts: string[] = [];
    selected.provider.synthesizeSessionIdentity = async (input) => {
      prompts.push(input.prompt);
      return { title: "Provider Chosen Name", worktreeSlug: "chosen-name" };
    };
    const service = createProviderService({
      defaultProvider: defaultProvider.provider,
      providersByInstanceId: new Map([
        ["claude-code", defaultProvider.provider],
        ["claude-sdk", selected.provider],
      ]),
    });

    await expect(
      service.synthesizeSessionIdentity(
        {
          runtimeAdapter: "claude-code",
          providerInstanceId: "claude-sdk",
          prompt: "Repair naming",
        },
        contextRecord(),
      ),
    ).resolves.toEqual({ title: "Provider Chosen Name", worktreeSlug: "chosen-name" });
    expect(prompts).toEqual(["Repair naming"]);
  });

  test("resolves the provider via the session's persisted binding.providerInstanceId", () => {
    const a = fakeProvider("claude-code", "claude-code");
    const b = fakeProvider("codex-cli", "codex-cli");
    const providersByInstanceId = new Map<string, ProviderRuntime>([
      ["claude-code", a.provider],
      ["codex-cli", b.provider],
    ]);

    // A claude-code session whose persisted binding points at the codex-cli
    // instance must route to provider B, NOT the adapter-default provider A.
    const bound: ProviderSessionBinding = {
      sessionId: "session-bound",
      providerInstanceId: "codex-cli",
      status: "running",
    };
    const { store } = memoryBindingStore([bound]);
    const service = createProviderService({
      defaultProvider: a.provider,
      providersByInstanceId,
      bindingStore: store,
    });

    const boundSession = session({ id: "session-bound", runtimeAdapter: "claude-code" });
    expect(service.providerFor(boundSession)).toBe(b.provider);
    // The binding was hydrated on construction.
    expect(service.getBinding("session-bound")).toEqual(bound);
  });

  test("falls back to defaultInstanceIdForDriver(adapter) for an unbound session", () => {
    const a = fakeProvider("claude-code", "claude-code");
    const b = fakeProvider("codex-cli", "codex-cli");
    const providersByInstanceId = new Map<string, ProviderRuntime>([
      ["claude-code", a.provider],
      ["codex-cli", b.provider],
    ]);
    const service = createProviderService({
      defaultProvider: a.provider,
      providersByInstanceId,
    });

    // No binding -> default instance id for the adapter kind.
    expect(service.providerFor(session({ id: "unbound", runtimeAdapter: "claude-code" }))).toBe(
      a.provider,
    );
    expect(service.providerFor(session({ id: "unbound-2", runtimeAdapter: "codex-cli" }))).toBe(
      b.provider,
    );
  });

  test("start honors an explicit request.providerInstanceId over the adapter default", () => {
    // A claude-code session started against the non-default `acp-claude-code`
    // instance must route to provider B and persist that binding, so every later
    // op (followUp/stop/interrupt) resolves the same non-default provider.
    const a = fakeProvider("claude-code", "claude-code");
    const b = fakeProvider("claude-sdk", "claude-code");
    const providersByInstanceId = new Map<string, ProviderRuntime>([
      ["claude-code", a.provider],
      ["claude-sdk", b.provider],
    ]);
    const { store, rows } = memoryBindingStore();
    const service = createProviderService({
      defaultProvider: a.provider,
      providersByInstanceId,
      bindingStore: store,
    });

    const s = session({ id: "session-acp", runtimeAdapter: "claude-code" });
    const binding = service.start(s, contextRecord(), {
      runtimeAdapter: "claude-code",
      prompt: "p",
      providerInstanceId: "claude-sdk",
    });

    expect(b.startedSessions).toEqual(["session-acp"]);
    expect(a.startedSessions).toEqual([]);
    expect(binding.providerInstanceId).toBe("claude-sdk");
    expect(rows.get("session-acp")!.providerInstanceId).toBe("claude-sdk");
    // Later ops resolve the same provider via the persisted binding.
    expect(service.providerFor(s)).toBe(b.provider);
  });

  test("start rejects an unknown request.providerInstanceId instead of mis-routing", () => {
    const a = fakeProvider("claude-code", "claude-code");
    const service = createProviderService({
      defaultProvider: a.provider,
      providersByInstanceId: new Map([["claude-code", a.provider]]),
    });
    expect(() =>
      service.start(session({ runtimeAdapter: "claude-code" }), contextRecord(), {
        runtimeAdapter: "claude-code",
        prompt: "p",
        providerInstanceId: "does-not-exist",
      }),
    ).toThrow(/Unknown provider instance/);
    expect(a.startedSessions).toEqual([]);
  });

  test("start rejects provider transport or configuration drift at the final launch boundary", () => {
    const selected = fakeProvider("codex-app-server", "codex-cli", "codex-app-server");
    selected.provider.instance.config = { modelProvider: "current" };
    const service = createProviderService({
      defaultProvider: selected.provider,
      providersByInstanceId: new Map([["codex-app-server", selected.provider]]),
    });
    const pinnedDigest = providerInstanceConfigDigest({ config: { modelProvider: "pinned" } });
    const request = {
      runtimeAdapter: "codex-cli" as const,
      prompt: "p",
      providerInstanceId: "codex-app-server",
    };

    expect(() =>
      service.start(session({ runtimeAdapter: "codex-cli" }), contextRecord(), request, {
        transport: "codex-app-server",
        configDigest: pinnedDigest,
      }),
    ).toThrow("configuration drifted after its workflow execution snapshot was resolved");
    expect(() =>
      service.start(session({ runtimeAdapter: "codex-cli" }), contextRecord(), request, {
        transport: "codex-pty",
        configDigest: providerInstanceConfigDigest(selected.provider.instance),
      }),
    ).toThrow("configuration drifted after its workflow execution snapshot was resolved");
    expect(selected.startedSessions).toEqual([]);
  });

  test("resume can bind a relocated session to an explicit target instance", async () => {
    const defaultProvider = fakeProvider("claude-code", "claude-code");
    const targetProvider = fakeProvider("claude-pty-target", "claude-code");
    const { store, rows } = memoryBindingStore();
    const service = createProviderService({
      defaultProvider: defaultProvider.provider,
      providersByInstanceId: new Map([
        ["claude-code", defaultProvider.provider],
        ["claude-pty-target", targetProvider.provider],
      ]),
      bindingStore: store,
    });
    const relocated = session({ id: "relocated", adapterSessionId: "native-session" });

    await service.resume(relocated, contextRecord(), "claude-pty-target");

    expect(targetProvider.resumedSessions).toEqual(["relocated"]);
    expect(defaultProvider.resumedSessions).toEqual([]);
    expect(rows.get("relocated")).toMatchObject({
      providerInstanceId: "claude-pty-target",
      adapterSessionId: "native-session",
    });
  });

  test("start rejects a runtime mode the selected transport cannot enforce", () => {
    const native = fakeProvider("opencode", "opencode");
    const acp = fakeProvider("opencode-sdk", "opencode", "opencode-sdk");
    const service = createProviderService({
      defaultProvider: native.provider,
      providersByInstanceId: new Map([
        ["opencode", native.provider],
        ["opencode-sdk", acp.provider],
      ]),
    });
    expect(() =>
      service.start(
        session({ launchOptions: { runtimeMode: "auto-accept-edits" } }),
        contextRecord(),
        {
          runtimeAdapter: "opencode",
          prompt: "p",
          providerInstanceId: "opencode-sdk",
          launchOptions: { runtimeMode: "auto-accept-edits" },
        },
      ),
    ).toThrow("not supported by transport 'opencode-sdk'");
    expect(acp.startedSessions).toEqual([]);
  });

  test("start persists a binding; status/forget mutate the store", () => {
    const a = fakeProvider("claude-code", "claude-code");
    const { store, rows } = memoryBindingStore();
    const service = createProviderService({
      defaultProvider: a.provider,
      providersByInstanceId: new Map([["claude-code", a.provider]]),
      bindingStore: store,
    });

    const s = session({ id: "session-x", runtimeAdapter: "claude-code" });
    service.start(s, contextRecord(), { runtimeAdapter: "claude-code", prompt: "p" });
    expect(a.startedSessions).toEqual(["session-x"]);
    expect(rows.get("session-x")).toBeDefined();
    expect(rows.get("session-x")!.providerInstanceId).toBe("claude-code");

    service.updateBindingStatus("session-x", "finished");
    expect(rows.get("session-x")!.status).toBe("finished");

    service.forgetBinding("session-x");
    expect(rows.get("session-x")).toBeUndefined();
    expect(service.getBinding("session-x")).toBeUndefined();
  });
});

test("ordinary recovery resume preserves saved native aliases and runtime metadata", async () => {
  const native = fakeProvider("claude-sdk", "claude-code", "claude-sdk");
  const record = session({ adapterSessionId: "native", status: "running" });
  const saved: ProviderSessionBinding = {
    sessionId: record.id,
    providerInstanceId: "claude-sdk",
    adapterSessionId: "native",
    resumeCursor: "native",
    status: "running",
    runtimePayload: {
      cwd: "/private/workspace",
      claudeMessageAliases: { forked: "original" },
      continuationKey: "saved-key",
    },
  };
  const store = memoryBindingStore([saved]);
  const service = createProviderService({
    defaultProvider: native.provider,
    providersByInstanceId: new Map([["claude-sdk", native.provider]]),
    bindingStore: store.store,
  });
  native.provider.resumeSession = () => ({
    sessionId: record.id,
    providerInstanceId: "claude-sdk",
    status: "starting",
    adapterSessionId: "native",
    resumeCursor: undefined,
  });
  const result = await service.resume(record, contextRecord());
  expect(result.runtimePayload).toEqual(saved.runtimePayload);
  expect(service.getBinding(record.id)?.runtimePayload).toEqual(saved.runtimePayload);
  expect(result.resumeCursor).toBe("native");
});

test("ordinary resume never carries an old cursor into a different native identity", async () => {
  const native = fakeProvider("claude-sdk", "claude-code", "claude-sdk");
  const record = session({ adapterSessionId: "old-native", status: "running" });
  const saved: ProviderSessionBinding = {
    sessionId: record.id,
    providerInstanceId: "claude-sdk",
    adapterSessionId: "old-native",
    resumeCursor: "old-cursor",
    status: "running",
  };
  const store = memoryBindingStore([saved]);
  native.provider.resumeSession = () => ({
    sessionId: record.id,
    providerInstanceId: "claude-sdk",
    status: "starting",
    adapterSessionId: "new-native",
    resumeCursor: undefined,
  });
  const service = createProviderService({
    defaultProvider: native.provider,
    providersByInstanceId: new Map([["claude-sdk", native.provider]]),
    bindingStore: store.store,
  });
  const result = await service.resume(record, contextRecord());
  expect(result.adapterSessionId).toBe("new-native");
  expect(result.resumeCursor).toBe("new-native");
});
