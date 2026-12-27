import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync, unlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexHomeLayout } from "./codex-app-server/codex-home-layout";
import type {
  ProviderRuntime,
  ProviderSessionBinding,
  RuntimeEvent,
  SessionRecord,
  FilesystemContextRecord,
} from "@agent-canvas/shared";
import { createProviderService } from "./provider-service";
import { providerContinuationReason } from "./provider-continuation";
const at = "2026-09-20T00:00:00Z";
function fixture() {
  const record: SessionRecord = {
    id: "s",
    hostId: "h",
    contextId: "c",
    runtimeAdapter: "codex-cli",
    adapterSessionId: "native-thread",
    status: "running",
    title: "Continuation",
    prompt: "",
    createdAt: at,
    updatedAt: at,
  };
  const context: FilesystemContextRecord = {
    id: "c",
    hostId: "h",
    path: "/tmp",
    type: "arbitrary_directory",
    label: "Temporary",
    createdAt: at,
    lastUsedAt: at,
  };
  let resolveReady!: () => void, rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const calls: string[] = [];
  const subscribers = new Map<string, (event: RuntimeEvent) => void>();
  const make = (id: string): ProviderRuntime => ({
    instance: {
      id,
      hostId: "h",
      kind: "codex-cli",
      transport: "codex-app-server",
      enabled: true,
      label: id,
      config: { homePath: "/tmp/canvas-native-shared", shadowHomePath: `/tmp/${id}-private` },
      createdAt: at,
      updatedAt: at,
    },
    capabilities: () => ({
      interrupt: true,
      structuredApprovals: true,
      modelSelection: true,
      threadRead: true,
      threadRollback: true,
      nativeResume: true,
      terminalSurface: false,
    }),
    startSession: () => {
      throw new Error("Not used");
    },
    resumeSession: () => {
      calls.push(`${id}:resume`);
      return {
        sessionId: "s",
        providerInstanceId: id,
        adapterSessionId: "native-thread",
        status: "starting",
      };
    },
    discoverCatalog: async () => {
      calls.push(`${id}:ready`);
      await ready;
      return { models: [], skills: [], commands: [], configOptions: [] };
    },
    sendTurn: () => {
      calls.push(`${id}:send`);
    },
    stopSession: () => {
      calls.push(`${id}:stop`);
    },
    interruptTurn: () => {},
    respondToApproval: () => ({ status: "not_found" }),
    respondToUserInput: () => {},
    onEvent: (cb) => {
      subscribers.set(id, cb);
      return () => {};
    },
  });
  const source = make("source"),
    target = make("target");
  let saved: ProviderSessionBinding = {
    sessionId: "s",
    providerInstanceId: "source",
    adapterSessionId: "native-thread",
    status: "running",
  };
  let blocked = false;
  const service = createProviderService({
    defaultProvider: source,
    providersByInstanceId: new Map([
      ["source", source],
      ["target", target],
    ]),
    lookupProviderInstance: (id) => (id === "source" ? source.instance : target.instance),
    bindingStore: {
      load: () => [saved],
      save: (value) => {
        saved = value;
      },
      updateStatus: () => {},
      remove: () => {},
    },
    withContinuationLock: async (_session, action) => {
      if (blocked) throw new Error("Pending question");
      return action();
    },
    prepareContinuation: async () => {
      calls.push("prepare:target");
    },
  });
  return {
    record,
    context,
    source,
    target,
    service,
    calls,
    subscribers,
    resolveReady,
    rejectReady,
    saved: () => saved,
    block: () => {
      blocked = true;
    },
  };
}
test("compatible profile switch persists only after native readiness and ignores late old-process events", async () => {
  const f = fixture();
  const events: RuntimeEvent[] = [];
  f.service.onEvent((event) => events.push(event));
  const pending = f.service.resume(f.record, f.context, "target");
  await Bun.sleep(0);
  expect(f.calls).toEqual(["source:stop", "prepare:target", "target:resume", "target:ready"]);
  expect(f.saved().providerInstanceId).toBe("source");
  expect(() => f.service.followUp(f.record, "unsafe")).toThrow("in progress");
  f.resolveReady();
  expect((await pending).providerInstanceId).toBe("target");
  expect(f.saved().runtimePayload?.continuationKey).toBe(
    codexHomeLayout(f.target.instance.config).continuationKey,
  );
  f.subscribers.get("source")!({
    sessionId: "s",
    type: "session_status",
    status: "stopped",
  } as RuntimeEvent);
  expect(events).toHaveLength(0);
  f.service.followUp(f.record, "next");
  expect(f.calls.at(-1)).toBe("target:send");
});
test("readiness failure stops target and retains original stopped binding without a retry", async () => {
  const f = fixture();
  const pending = f.service.resume(f.record, f.context, "target");
  await Bun.sleep(0);
  f.rejectReady(new Error("Native resume rejected"));
  await expect(pending).rejects.toThrow("original routing identity is retained");
  expect(f.saved()).toMatchObject({
    providerInstanceId: "source",
    adapterSessionId: "native-thread",
    status: "stopped",
  });
  expect(f.calls.filter((call) => call === "target:resume")).toHaveLength(1);
  expect(f.calls).toContain("target:stop");
});
test("stop during continuation cancels completion and never promotes target binding", async () => {
  const f = fixture();
  const pending = f.service.resume(f.record, f.context, "target");
  await Bun.sleep(0);
  void f.service.stop(f.record);
  f.resolveReady();
  await expect(pending).rejects.toThrow("was stopped");
  expect(f.saved().providerInstanceId).toBe("source");
});
test("disabled, foreign home, kind, transport and pending work are refused before stopping source", async () => {
  const f = fixture();
  f.target.instance.enabled = false;
  expect(() => f.service.resume(f.record, f.context, "target")).toThrow("disabled");
  f.target.instance.enabled = true;
  f.target.instance.config.homePath = "/tmp/different-native-history";
  expect(() => f.service.resume(f.record, f.context, "target")).toThrow(
    "same native Codex history",
  );
  f.target.instance.config.homePath = f.source.instance.config.homePath;
  f.target.instance.kind = "claude-code";
  expect(() => f.service.resume(f.record, f.context, "target")).toThrow("kind");
  f.target.instance.kind = "codex-cli";
  f.target.instance.transport = "codex-pty";
  expect(() => f.service.resume(f.record, f.context, "target")).toThrow("transports differ");
  f.target.instance.transport = "codex-app-server";
  f.block();
  await expect(f.service.resume(f.record, f.context, "target")).rejects.toThrow("Pending question");
  expect(f.calls).toEqual([]);
});
test("recorded native home identity detects source profile drift", () => {
  const f = fixture();
  expect(
    providerContinuationReason(f.source.instance, f.target.instance, {
      sessionId: "s",
      providerInstanceId: "source",
      status: "running",
      runtimePayload: { continuationKey: "codex:home:/tmp/original" },
    }),
  ).toContain("changed since");
});

test("saved legacy default-home aliases continue only when existing realpaths prove identical history", () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-legacy-continuation-"));
  const actual = join(root, "actual"),
    alias = join(root, "alias"),
    other = join(root, "other");
  mkdirSync(actual);
  mkdirSync(other);
  symlinkSync(actual, alias);
  const lexical = join(alias, "fresh"),
    history = join(actual, "fresh");
  // The old implementation could persist this lexical key before mkdir.
  const saved: ProviderSessionBinding = {
    sessionId: "s",
    providerInstanceId: "source",
    status: "running",
    runtimePayload: { continuationKey: `codex:home:${lexical}` },
  };
  const f = fixture();
  f.source.instance.config = { homePath: history };
  f.target.instance.config = { homePath: lexical };
  try {
    expect(providerContinuationReason(f.source.instance, f.target.instance, saved)).toContain(
      "changed since",
    );
    mkdirSync(history);
    expect(providerContinuationReason(f.source.instance, f.target.instance, saved)).toBeUndefined();
    f.target.instance.config = { homePath: history, env: { CODEX_SQLITE_HOME: other } };
    expect(providerContinuationReason(f.source.instance, f.target.instance, saved)).toContain(
      "same native Codex history",
    );
    f.source.instance.config = { homePath: history, env: { CODEX_SQLITE_HOME: other } };
    expect(providerContinuationReason(f.source.instance, f.target.instance, saved)).toContain(
      "changed since",
    );
    const oldCustom = {
      ...saved,
      runtimePayload: { continuationKey: `codex:home:${lexical}:sqlite:${other}` },
    };
    expect(providerContinuationReason(f.source.instance, f.target.instance, oldCustom)).toContain(
      "changed since",
    );
    f.source.instance.config = { homePath: history };
    f.target.instance.config = { homePath: history };
    unlinkSync(alias);
    symlinkSync(other, alias);
    mkdirSync(join(other, "fresh"));
    expect(providerContinuationReason(f.source.instance, f.target.instance, saved)).toContain(
      "changed since",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
