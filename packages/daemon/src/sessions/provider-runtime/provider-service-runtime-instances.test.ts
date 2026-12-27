import { describe, expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  ProviderCapabilities,
  ProviderInstanceRecord,
  ProviderRuntime,
  ProviderSessionBinding,
  RuntimeAdapter,
  RuntimeEvent,
  SessionRecord,
  StartSessionInput,
} from "@agent-canvas/shared";
import { createProviderService, type ProviderBindingStore } from "./provider-service";

const CAPS: ProviderCapabilities = {
  interrupt: false,
  structuredApprovals: false,
  modelSelection: false,
  threadRead: false,
  threadRollback: false,
  nativeResume: false,
  terminalSurface: false,
};

// A ProviderRuntime that records starts and can emit events (to prove a lazily
// built provider is subscribed for fan-out).
function fakeProvider(instanceId: string, kind: RuntimeAdapter) {
  const instance: ProviderInstanceRecord = {
    id: instanceId,
    kind,
    hostId: "host-1",
    label: instanceId,
    transport: kind === "claude-code" ? "claude-pty" : "codex-pty",
    config: {},
    enabled: true,
    createdAt: "2026-07-04T00:00:00.000Z",
    updatedAt: "2026-07-04T00:00:00.000Z",
  };
  const startedSessions: string[] = [];
  const subscribers = new Set<(event: RuntimeEvent) => void>();
  const provider: ProviderRuntime = {
    instance,
    capabilities: () => CAPS,
    startSession: (input: StartSessionInput): ProviderSessionBinding => {
      startedSessions.push(input.session.id);
      return { sessionId: input.session.id, providerInstanceId: instanceId, status: "starting" };
    },
    resumeSession: (input) => ({
      sessionId: input.session.id,
      providerInstanceId: instanceId,
      status: "starting",
    }),
    sendTurn: () => {},
    interruptTurn: () => {},
    respondToApproval: () => ({ status: "not_found" }),
    respondToUserInput: () => {},
    stopSession: () => {},
    onEvent: (cb: (event: RuntimeEvent) => void) => {
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
  };
  const emit = (event: RuntimeEvent) => {
    for (const cb of subscribers) cb(event);
  };
  return { provider, startedSessions, emit };
}

function record(
  id: string,
  kind: RuntimeAdapter,
  transport: ProviderInstanceRecord["transport"],
): ProviderInstanceRecord {
  return {
    id,
    kind,
    hostId: "host-1",
    label: id,
    transport,
    config: {},
    enabled: true,
    createdAt: "2026-07-04T00:00:00.000Z",
    updatedAt: "2026-07-04T00:00:00.000Z",
  };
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

describe("ProviderService — runtime-created instances (no-restart invariant)", () => {
  // The KEY slice-6 test: an instance that did NOT exist when the static registry
  // was built (i.e. created via the CRUD routes after boot) must still route
  // correctly. The service resolves it lazily through the injected
  // lookup + build, exactly as the live daemon does with a DB re-query.
  test("providerFor resolves a runtime-created instance via lazy lookup + build", () => {
    const base = fakeProvider("claude-code", "claude-code");
    // The runtime-created instance is absent from the static registry.
    const registry = new Map<string, ProviderRuntime>([["claude-code", base.provider]]);

    // Simulate the persisted catalog gaining a row after boot.
    const catalog = new Map<string, ProviderInstanceRecord>();
    const acp = fakeProvider("acp-custom", "claude-code");
    const appServer = fakeProvider("codex-custom", "codex-cli");
    let builds = 0;

    const service = createProviderService({
      defaultProvider: base.provider,
      providersByInstanceId: registry,
      lookupProviderInstance: (id) => catalog.get(id),
      buildProvider: (instance) => {
        builds += 1;
        // Mirror the daemon builder: the transport selects the provider.
        return instance.transport === "claude-sdk" ? acp.provider : appServer.provider;
      },
    });

    // Bind a session to the not-yet-created instance, then "create" it.
    catalog.set("acp-custom", record("acp-custom", "claude-code", "claude-sdk"));
    const s = session({ id: "s-acp", runtimeAdapter: "claude-code" });
    service.start(s, contextRecord(), {
      runtimeAdapter: "claude-code",
      prompt: "p",
      providerInstanceId: "acp-custom",
    });

    // Routed to the lazily-built provider, NOT the adapter default — with no
    // restart and no rebuild of the registry.
    expect(acp.provider.startSession).toBeDefined();
    expect(acp.startedSessions).toEqual(["s-acp"]);
    expect(base.startedSessions).toEqual([]);
    expect(service.providerFor(s)).toBe(acp.provider);

    // A different runtime instance of a different transport resolves to its own
    // provider — "correct provider per transport".
    catalog.set("codex-custom", record("codex-custom", "codex-cli", "codex-app-server"));
    const s2 = session({ id: "s-codex", runtimeAdapter: "codex-cli" });
    service.start(s2, contextRecord(), {
      runtimeAdapter: "codex-cli",
      prompt: "p",
      providerInstanceId: "codex-custom",
    });
    expect(service.providerFor(s2)).toBe(appServer.provider);

    // Each instance built exactly once (cached): 2 instances -> 2 builds, and a
    // repeat resolve does not rebuild.
    service.providerFor(s);
    service.providerFor(s2);
    expect(builds).toBe(2);
  });

  test("a lazily-built provider's events fan out to service subscribers", () => {
    const base = fakeProvider("claude-code", "claude-code");
    const custom = fakeProvider("acp-custom", "claude-code");
    const catalog = new Map<string, ProviderInstanceRecord>([
      ["acp-custom", record("acp-custom", "claude-code", "claude-sdk")],
    ]);
    const service = createProviderService({
      defaultProvider: base.provider,
      providersByInstanceId: new Map([["claude-code", base.provider]]),
      lookupProviderInstance: (id) => catalog.get(id),
      buildProvider: () => custom.provider,
    });

    const received: RuntimeEvent[] = [];
    service.onEvent((event) => received.push(event));

    // Force the lazy build by routing to the custom instance.
    const s = session({ id: "s1", runtimeAdapter: "claude-code" });
    service.start(s, contextRecord(), {
      runtimeAdapter: "claude-code",
      prompt: "p",
      providerInstanceId: "acp-custom",
    });

    const event: RuntimeEvent = {
      type: "notice",
      sessionId: "s1",
      providerInstanceId: "acp-custom",
      providerKind: "claude-code",
      text: "hi",
    } as RuntimeEvent;
    custom.emit(event);
    expect(received).toEqual([event]);
  });

  test("forgetProviderInstance drops the cache; after 'deletion' the id stops resolving", () => {
    const base = fakeProvider("claude-code", "claude-code");
    const codexDefault = fakeProvider("codex-cli", "codex-cli");
    const custom = fakeProvider("custom", "codex-cli");
    const catalog = new Map<string, ProviderInstanceRecord>([
      ["custom", record("custom", "codex-cli", "codex-app-server")],
    ]);
    const { store } = memoryBindingStore([
      { sessionId: "s1", providerInstanceId: "custom", status: "running" },
    ]);
    let builds = 0;
    const service = createProviderService({
      defaultProvider: base.provider,
      providersByInstanceId: new Map([
        ["claude-code", base.provider],
        ["codex-cli", codexDefault.provider],
      ]),
      bindingStore: store,
      lookupProviderInstance: (id) => catalog.get(id),
      buildProvider: () => {
        builds += 1;
        return custom.provider;
      },
    });

    const s = session({ id: "s1", runtimeAdapter: "codex-cli" });
    expect(service.providerFor(s)).toBe(custom.provider);
    expect(builds).toBe(1);

    // An UPDATE evicts the cache; the next resolve rebuilds from fresh config.
    service.forgetProviderInstance("custom");
    expect(service.providerFor(s)).toBe(custom.provider);
    expect(builds).toBe(2);

    // A DELETE removes the row + evicts the cache -> the id no longer resolves,
    // so routing falls back to the configured default provider (not the stale provider).
    catalog.delete("custom");
    service.forgetProviderInstance("custom");
    expect(() => service.providerFor(s)).toThrow(
      "Unknown or unavailable provider instance: custom",
    );
  });

  test("start still rejects a truly unknown id (absent from registry AND catalog)", () => {
    const base = fakeProvider("claude-code", "claude-code");
    const service = createProviderService({
      defaultProvider: base.provider,
      providersByInstanceId: new Map([["claude-code", base.provider]]),
      lookupProviderInstance: () => undefined,
      buildProvider: () => base.provider,
    });
    expect(() =>
      service.start(session({ runtimeAdapter: "claude-code" }), contextRecord(), {
        runtimeAdapter: "claude-code",
        prompt: "p",
        providerInstanceId: "ghost",
      }),
    ).toThrow(/Unknown provider instance/);
  });
});

test("a runtime cached by workspace discovery after startup is subscribed exactly once", () => {
  const base = fakeProvider("claude-code", "claude-code");
  const discovered = fakeProvider("discovered", "codex-cli");
  const registry = new Map<string, ProviderRuntime>();
  const service = createProviderService({
    defaultProvider: base.provider,
    providersByInstanceId: registry,
  });
  const received: RuntimeEvent[] = [];
  service.onEvent((event) => received.push(event));
  registry.set("discovered", discovered.provider);
  const record = session({ id: "catalog-first", runtimeAdapter: "codex-cli" });
  service.start(record, contextRecord(), {
    runtimeAdapter: "codex-cli",
    prompt: "p",
    providerInstanceId: "discovered",
  });
  service.providerFor(record);
  service.providerFor(record);
  const event: RuntimeEvent = {
    type: "message_chunk",
    role: "assistant",
    text: "native output",
    sessionId: record.id,
    providerInstanceId: "discovered",
    providerKind: "codex-cli",
    timestamp: "2026-09-20T00:00:00Z",
  };
  discovered.emit(event);
  expect(received).toEqual([event]);
  expect(discovered.startedSessions).toEqual([record.id]);
});
