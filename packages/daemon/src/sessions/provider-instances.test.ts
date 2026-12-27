import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  RUNTIME_ADAPTERS,
  defaultInstanceIdForDriver,
  type ProviderInstanceRecord,
  type ProviderSessionBinding,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  deleteProviderSessionBinding,
  ensureProviderInstance,
  getProviderSessionBinding,
  listProviderInstances,
  listProviderSessionBindings,
  mergeProviderSessionBindingRuntimePayload,
  updateProviderSessionBindingStatus,
  upsertProviderSessionBinding,
} from "./store";

function seededInstance(kind: (typeof RUNTIME_ADAPTERS)[number]): ProviderInstanceRecord {
  return {
    id: defaultInstanceIdForDriver(kind),
    kind,
    hostId: "host-1",
    label: `${kind} (default)`,
    transport: kind === "claude-code" ? "claude-pty" : "codex-pty",
    config: { model: "default" },
    enabled: true,
    createdAt: "2026-07-04T00:00:00.000Z",
    updatedAt: "2026-07-04T00:00:00.000Z",
  };
}

describe("provider_instances persistence", () => {
  test("seeding is idempotent and round-trips one default instance per kind", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);

    for (const kind of RUNTIME_ADAPTERS) ensureProviderInstance(db, seededInstance(kind));
    // Re-run: ensureProviderInstance must NOT clobber (INSERT OR IGNORE).
    for (const kind of RUNTIME_ADAPTERS) {
      ensureProviderInstance(db, { ...seededInstance(kind), label: "SHOULD NOT OVERWRITE" });
    }

    const instances = listProviderInstances(db);
    expect(instances).toHaveLength(RUNTIME_ADAPTERS.length);

    const claude = instances.find((i) => i.id === "claude-code");
    expect(claude).toBeDefined();
    expect(claude!.kind).toBe("claude-code");
    expect(claude!.label).toBe("claude-code (default)");
    expect(claude!.transport).toBe("claude-pty");
    expect(claude!.enabled).toBe(true);
    // config round-trips through JSON.
    expect(claude!.config).toEqual({ model: "default" });
    // Instance id equals the kind slug for defaults.
    expect(claude!.id).toBe(defaultInstanceIdForDriver("claude-code"));
  });
});

describe("provider_session_bindings persistence", () => {
  const binding: ProviderSessionBinding = {
    sessionId: "session-1",
    providerInstanceId: "codex-cli",
    adapterSessionId: "codex:abc",
    resumeCursor: "cursor-7",
    runtimePayload: { ptyId: "p-9" },
    status: "running",
  };

  test("upsert -> read-back round-trips every field", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);

    upsertProviderSessionBinding(db, binding);
    const loaded = getProviderSessionBinding(db, "session-1");
    expect(loaded).toEqual(binding);
    expect(listProviderSessionBindings(db)).toEqual([binding]);
  });

  test("upsert replaces an existing binding for the same session id", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);

    upsertProviderSessionBinding(db, binding);
    upsertProviderSessionBinding(db, { ...binding, providerInstanceId: "claude-code" });

    const all = listProviderSessionBindings(db);
    expect(all).toHaveLength(1);
    expect(all[0]!.providerInstanceId).toBe("claude-code");
  });

  test("status update and delete", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);

    upsertProviderSessionBinding(db, binding);
    updateProviderSessionBindingStatus(db, "session-1", "stopped");
    expect(getProviderSessionBinding(db, "session-1")!.status).toBe("stopped");

    deleteProviderSessionBinding(db, "session-1");
    expect(getProviderSessionBinding(db, "session-1")).toBeUndefined();
    expect(listProviderSessionBindings(db)).toEqual([]);
  });

  test("provider runtime metadata merges without discarding transport state", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);

    upsertProviderSessionBinding(db, {
      ...binding,
      runtimePayload: { transport: "codex-app-server", existing: true },
    });
    mergeProviderSessionBindingRuntimePayload(db, "session-1", {
      reportedModel: "gpt-5.6-sol",
      modelProvider: "openai",
    });

    expect(getProviderSessionBinding(db, "session-1")?.runtimePayload).toEqual({
      transport: "codex-app-server",
      existing: true,
      reportedModel: "gpt-5.6-sol",
      modelProvider: "openai",
    });
  });

  test("optional fields persist as absent when unset", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);

    const minimal: ProviderSessionBinding = {
      sessionId: "session-2",
      providerInstanceId: "codex-cli",
      status: "created",
    };
    upsertProviderSessionBinding(db, minimal);
    const loaded = getProviderSessionBinding(db, "session-2");
    expect(loaded).toEqual(minimal);
    expect(loaded!.adapterSessionId).toBeUndefined();
    expect(loaded!.runtimePayload).toBeUndefined();
  });
});
