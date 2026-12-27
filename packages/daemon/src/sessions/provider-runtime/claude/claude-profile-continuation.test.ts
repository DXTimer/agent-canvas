import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../../../db/schema";
import { getSession, insertSession } from "../../store";
import { commitRuntimeEvent } from "../../runtime-event-commit";
import type {
  ClaudeRuntimeIdentity,
  FilesystemContextRecord,
  NativeResumeReceipt,
  ProviderInstanceRecord,
  ProviderRuntime,
  ProviderSessionBinding,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import { createProviderService } from "../provider-service";
import {
  claudeProfileConfigRevision,
  decodeClaudeProfileConfig,
  resolveClaudeRuntime,
} from "./claude-profile-config";
import { providerContinuationReason } from "../provider-continuation";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const at = "2026-10-14T00:00:00Z";
const identity = (p: ProviderInstanceRecord): ClaudeRuntimeIdentity =>
  resolveClaudeRuntime(decodeClaudeProfileConfig(p.config), {
    profile: { hostId: p.hostId, instanceId: p.id },
    configRevision: claudeProfileConfigRevision(decodeClaudeProfileConfig(p.config)),
    transport: p.transport as "claude-sdk",
    homeDirectory: "/home/test",
    configurationBaseDirectory: "/work",
    cwd: "/work",
    environment: {},
  }).identity;

function fixture() {
  const session = {
    id: "s",
    hostId: "h",
    contextId: "c",
    runtimeAdapter: "claude-code",
    adapterSessionId: "native",
    status: "running",
    title: "test",
    prompt: "",
    createdAt: at,
    updatedAt: at,
  } as SessionRecord;
  const context = {
    id: "c",
    hostId: "h",
    path: "/work",
    type: "arbitrary_directory",
    label: "work",
    createdAt: at,
    lastUsedAt: at,
  } as FilesystemContextRecord;
  const profile = (id: string): ProviderInstanceRecord => ({
    id,
    hostId: "h",
    kind: "claude-code",
    transport: "claude-sdk",
    label: id,
    enabled: true,
    config: { homePath: "/accounts/shared", command: `/bin/${id}` },
    createdAt: at,
    updatedAt: at,
  });
  const source = profile("source"),
    target = profile("target");
  const records = new Map([source, target].map((p) => [p.id, p]));
  const calls: string[] = [];
  const events: RuntimeEvent[] = [];
  const callbacks = new Map<string, (event: RuntimeEvent) => void>();
  const ready = deferred<NativeResumeReceipt>();
  const entered = deferred<void>();
  const receipt = {
    providerInstanceId: "target",
    adapterSessionId: "native",
    runtimeGenerationId: "target-generation",
  };
  let sourceStop: () => Promise<void> = async () => {};
  let targetStop: () => Promise<void> = async () => {};
  let busy = false,
    failSave = false;
  const provider = (instance: ProviderInstanceRecord): ProviderRuntime => ({
    instance,
    capabilities: () => ({
      nativeResume: true,
      interrupt: true,
      structuredApprovals: true,
      modelSelection: true,
      threadRead: true,
      threadRollback: false,
      terminalSurface: false,
    }),
    startSession: () => {
      throw Error("unused");
    },
    resumeSession: (input) => {
      calls.push(`${instance.id}:resume`);
      expect(input.binding?.runtimePayload?.claudeRuntime?.profile.instanceId).toBe(instance.id);
      return {
        sessionId: "s",
        providerInstanceId: instance.id,
        adapterSessionId: "native",
        status: "starting",
        runtimePayload: {
          claudeRuntime: {
            ...identity(instance),
            runtimeGenerationId: receipt.runtimeGenerationId,
          },
        },
      };
    },
    confirmNativeResume: async () => {
      calls.push(`${instance.id}:ready`);
      entered.resolve();
      return ready.promise;
    },
    stopSession: async () => {
      calls.push(`${instance.id}:stop`);
      await (instance.id === "source" ? sourceStop() : targetStop());
    },
    sendTurn: () => {
      calls.push(`${instance.id}:send`);
    },
    interruptTurn: () => {},
    respondToApproval: () => ({ status: "not_found" }),
    respondToUserInput: () => {},
    onEvent: (cb) => {
      callbacks.set(instance.id, cb);
      return () => {};
    },
  });
  const providers = [provider(source), provider(target)];
  let saved: ProviderSessionBinding = {
    sessionId: "s",
    providerInstanceId: "source",
    adapterSessionId: "native",
    status: "running",
    runtimePayload: {
      claudeRuntime: { ...identity(source), runtimeGenerationId: "source-generation" },
    },
  };
  const service = createProviderService({
    defaultProvider: providers[0]!,
    providersByInstanceId: new Map(providers.map((p) => [p.instance.id, p])),
    lookupProviderInstance: (id) => records.get(id),
    getCurrentSession: () => session,
    resolveClaudeContinuationIdentity: identity,
    now: () => at,
    onBindingPromoted: (binding) => {
      expect(saved).toBe(binding);
      expect(service.getBinding("s")).toBe(binding);
      calls.push(`promote:${binding.providerInstanceId}`);
    },
    continuationTimeoutMs: 25,
    bindingStore: {
      load: () => [saved],
      save: (b) => {
        if (failSave && b.providerInstanceId === "target") throw Error("private DB error");
        saved = b;
      },
      updateStatus: () => {},
      remove: () => {},
    },
    withContinuationLock: async (_s, action) => {
      if (busy) throw Error("pending durable work");
      return action();
    },
    prepareContinuation: async (_s, p) => {
      calls.push(`prepare:${p.id}`);
    },
  });
  service.onEvent((e) => events.push(e));
  const run = (signal?: AbortSignal) =>
    service.continueProfile(
      session,
      context,
      {
        providerInstanceId: "target",
        expectedProviderInstanceId: "source",
        expectedAdapterSessionId: "native",
      },
      signal,
    );
  return {
    service,
    session,
    context,
    source,
    target,
    providers,
    calls,
    callbacks,
    events,
    ready,
    entered,
    receipt,
    run,
    saved: () => saved,
    setSourceStop: (fn: typeof sourceStop) => {
      sourceStop = fn;
    },
    setTargetStop: (fn: typeof targetStop) => {
      targetStop = fn;
    },
    busy: () => {
      busy = true;
    },
    failSave: () => {
      failSave = true;
    },
  };
}

test("Claude continuation commits only a native receipt with the original ID and new generation", async () => {
  const f = fixture();
  const pending = f.run();
  await f.entered.promise;
  expect(f.calls).toEqual(["source:stop", "prepare:target", "target:resume", "target:ready"]);
  expect(f.saved().providerInstanceId).toBe("source");
  expect(() => f.service.followUp(f.session, "draft")).toThrow("in progress");
  expect(() => f.service.providerFor(f.session)).toThrow("in progress");
  expect(() =>
    f.service.persistRuntimeBinding({ ...f.saved(), providerInstanceId: "target" }),
  ).toThrow("in progress");
  f.ready.resolve(f.receipt);
  const result = await pending;
  expect(result.providerInstanceId).toBe("target");
  expect(f.calls.at(-1)).toBe("promote:target");
  expect(result.adapterSessionId).toBe("native");
  expect(result.runtimePayload?.claudeRuntime).toMatchObject({
    profile: { instanceId: "target" },
    configRevision: identity(f.target).configRevision,
    runtimeGenerationId: "target-generation",
  });
  const count = f.events.length;
  f.callbacks.get("source")!({
    sessionId: "s",
    providerInstanceId: "source",
    runtimeGenerationId: "source-generation",
    type: "session_status",
    status: "failed",
    timestamp: at,
  } as RuntimeEvent);
  f.callbacks.get("target")!({
    sessionId: "s",
    providerInstanceId: "target",
    runtimeGenerationId: "old-target-generation",
    type: "session_status",
    status: "failed",
    timestamp: at,
  } as RuntimeEvent);
  expect(f.events).toHaveLength(count);
  expect(() =>
    f.service.persistRuntimeBinding({ ...f.saved(), providerInstanceId: "source" }),
  ).toThrow("superseded");
  f.service.followUp(f.session, "explicit next input");
  expect(f.calls.at(-1)).toBe("target:send");
});

test("a ready retry admits its generation into canonical lifecycle after the source stopped", async () => {
  const f = fixture();
  f.session.status = "stopped";
  const db = new Database(":memory:");
  try {
    initializeDaemonDatabase(db);
    insertSession(db, f.session);
    commitRuntimeEvent(db, {
      sessionId: "s",
      providerInstanceId: "source",
      providerKind: "claude-code",
      runtimeGenerationId: "source-generation",
      timestamp: at,
      type: "session_status",
      status: "stopped",
    });
    const pending = f.run();
    await f.entered.promise;
    f.ready.resolve(f.receipt);
    await pending;
    for (const event of f.events) commitRuntimeEvent(db, event);
    expect(getSession(db, "s")?.status).toBe("running");
    expect(getSession(db, "s")?.runtimeSummary).toMatchObject({
      runtimeGenerationId: "target-generation",
    });
    expect(getSession(db, "s")?.runtimeSummary?.terminalStatus).toBeUndefined();
    commitRuntimeEvent(db, {
      sessionId: "s",
      providerInstanceId: "source",
      providerKind: "claude-code",
      runtimeGenerationId: "source-generation",
      timestamp: at,
      type: "session_status",
      status: "failed",
    });
    expect(getSession(db, "s")?.status).toBe("running");
  } finally {
    db.close();
  }
});

test("foreign history, PTY, missing identity and source drift fail before stopping the source", async () => {
  for (const mode of ["history", "pty", "legacy", "drift", "host"]) {
    const f = fixture();
    if (mode === "history") f.target.config.homePath = "/accounts/another";
    if (mode === "pty") f.target.transport = "claude-pty";
    if (mode === "legacy") f.saved().runtimePayload = {};
    if (mode === "drift") f.source.config.command = "/bin/changed";
    if (mode === "host") f.target.hostId = "another-host";
    expect(() => f.run()).toThrow();
    expect(f.calls).toEqual([]);
  }
});

test("same history may use another credential namespace, without relaxing ordinary resume identity", () => {
  const f = fixture();
  f.source.config = {};
  f.target.config = { homePath: "/home/test/.claude" };
  const source = identity(f.source),
    target = identity(f.target);
  expect(source.credentialScopeKey).not.toBe(target.credentialScopeKey);
  const binding = { ...f.saved(), runtimePayload: { claudeRuntime: source } };
  expect(
    providerContinuationReason(f.source, f.target, binding, { source, target }),
  ).toBeUndefined();
});

test("expected native identity and pending input are rechecked under admission", async () => {
  const f = fixture();
  f.session.adapterSessionId = "changed";
  expect(() => f.run()).toThrow("changed");
  expect(f.calls).toEqual([]);
  const g = fixture();
  g.callbacks.get("source")!({
    sessionId: "s",
    providerInstanceId: "source",
    runtimeGenerationId: "source-generation",
    type: "user_input_request",
    requestId: "q",
    timestamp: at,
  } as RuntimeEvent);
  await expect(g.run()).rejects.toThrow("pending provider input");
  expect(g.calls).toEqual([]);
  const h = fixture();
  h.busy();
  await expect(h.run()).rejects.toThrow("pending durable work");
  expect(h.calls).toEqual([]);
});

test("source or destination changes during readiness cannot promote a superseded plan", async () => {
  for (const side of ["source", "target", "native", "workspace"] as const) {
    const f = fixture();
    const pending = f.run();
    await f.entered.promise;
    if (side === "native") f.session.adapterSessionId = "changed";
    else if (side === "workspace") f.session.contextId = "changed";
    else f[side].config.model = "changed";
    f.ready.resolve(f.receipt);
    await expect(pending).rejects.toThrow("changed");
    expect(f.saved()).toMatchObject({
      providerInstanceId: "source",
      adapterSessionId: "native",
      status: "stopped",
    });
    expect(f.calls).toContain("target:stop");
    expect(f.calls).not.toContain("promote:target");
  }
});

test("readiness mismatches and failures retain the stopped original route and never replay input", async () => {
  for (const mode of ["identity", "generation", "failure", "save"]) {
    const f = fixture();
    const pending = f.run();
    await f.entered.promise;
    if (mode === "save") f.failSave();
    if (mode === "failure") f.ready.reject(Error("private provider output"));
    else
      f.ready.resolve({
        ...f.receipt,
        ...(mode === "identity"
          ? { adapterSessionId: "wrong" }
          : mode === "generation"
            ? { runtimeGenerationId: "wrong" }
            : {}),
      });
    await expect(pending).rejects.toThrow();
    expect(f.saved()).toMatchObject({
      providerInstanceId: "source",
      adapterSessionId: "native",
      status: "stopped",
    });
    expect(f.calls).toContain("target:stop");
    expect(f.calls).not.toContain("promote:target");
    expect(f.calls.some((c) => c.endsWith(":send"))).toBe(false);
    expect(f.events.some((e) => e.type === "session_status" && e.status === "stopped")).toBe(true);
  }
});

test("stop or HTTP cancellation during readiness settles promptly without promoting target", async () => {
  for (const mode of ["stop", "abort"]) {
    const f = fixture();
    const abort = new AbortController();
    const pending = f.run(abort.signal);
    await f.entered.promise;
    const stopped = mode === "stop" ? f.service.stop(f.session) : Promise.resolve(abort.abort());
    await expect(pending).rejects.toThrow("cancelled");
    await stopped;
    expect(f.saved()).toMatchObject({ providerInstanceId: "source", status: "stopped" });
    f.ready.resolve(f.receipt);
    expect(f.saved().providerInstanceId).toBe("source");
  }
});

test("cancellation while source cleanup is outstanding does not start a target", async () => {
  const f = fixture();
  const stop = deferred<void>(),
    entered = deferred<void>();
  f.setSourceStop(async () => {
    entered.resolve();
    await stop.promise;
  });
  const abort = new AbortController();
  const pending = f.run(abort.signal);
  await entered.promise;
  abort.abort();
  stop.resolve();
  await expect(pending).rejects.toThrow("cancelled");
  expect(f.calls).toEqual(["source:stop"]);
  expect(f.saved().status).toBe("stopped");
});

test("unconfirmed cleanup is an explicit failed state, and a readiness deadline never implies success", async () => {
  const f = fixture();
  f.setTargetStop(async () => {
    throw Error("native cleanup uncertain");
  });
  const pending = f.run();
  await f.entered.promise;
  f.ready.reject(Error("failed readiness"));
  await expect(pending).rejects.toThrow("cleanup could not be confirmed");
  expect(f.saved()).toMatchObject({ providerInstanceId: "source", status: "failed" });
  const g = fixture();
  await expect(g.run()).rejects.toThrow("timed out");
  expect(g.saved().providerInstanceId).toBe("source");
});

test("admission is repeated after source cleanup, before any target process starts", async () => {
  const f = fixture();
  f.setSourceStop(async () => {
    f.source.config.command = "/changed";
  });
  await expect(f.run()).rejects.toThrow("changed");
  expect(f.calls).toEqual(["source:stop"]);
  expect(f.saved().status).toBe("stopped");
});

test("target input, child work and terminal events prevent promotion", async () => {
  for (const event of [
    { type: "user_input_request", requestId: "pending" },
    { type: "approval_request", requestId: "approval", tool: "Read" },
    { type: "child_work_status", status: "running", childId: "child" },
    { type: "session_status", status: "failed" },
  ]) {
    const f = fixture();
    const pending = f.run();
    await f.entered.promise;
    f.callbacks.get("target")!({
      ...event,
      sessionId: "s",
      providerInstanceId: "target",
      runtimeGenerationId: "target-generation",
      timestamp: at,
    } as RuntimeEvent);
    f.ready.resolve(f.receipt);
    await expect(pending).rejects.toThrow("pending input or stopped");
    expect(f.saved()).toMatchObject({ providerInstanceId: "source", status: "stopped" });
    expect(f.events.some((e) => e.providerInstanceId === "target")).toBe(false);
  }
});

test("an unadmitted runtime identity or reused generation never reaches readiness", async () => {
  for (const mode of ["profile", "generation"]) {
    const f = fixture();
    const resume = f.providers[1]!.resumeSession;
    f.providers[1]!.resumeSession = (input) => {
      const binding = resume(input);
      const runtime = binding.runtimePayload!.claudeRuntime!;
      return {
        ...binding,
        runtimePayload: {
          ...binding.runtimePayload,
          claudeRuntime: {
            ...runtime,
            ...(mode === "profile"
              ? { configDirectory: "/wrong" }
              : { runtimeGenerationId: "source-generation" }),
          },
        },
      };
    };
    await expect(f.run()).rejects.toThrow("differs from the admitted");
    expect(f.calls).not.toContain("target:ready");
    expect(f.saved()).toMatchObject({ providerInstanceId: "source", status: "stopped" });
  }
});

test("deleted bindings are not resurrected by a late continuation completion", async () => {
  const f = fixture();
  const pending = f.run();
  await f.entered.promise;
  f.service.forgetBinding("s");
  f.ready.resolve(f.receipt);
  await expect(pending).rejects.toThrow("superseded");
  expect(f.service.getBinding("s")).toBeUndefined();
  expect(f.calls).toContain("target:stop");
  expect(f.calls).not.toContain("prepare:source");
});

test("uncertain source cleanup keeps the original route visibly failed", async () => {
  const f = fixture();
  f.setSourceStop(async () => {
    throw Error("private native stop failure");
  });
  await expect(f.run()).rejects.toThrow("original routing identity is retained");
  expect(f.saved()).toMatchObject({ providerInstanceId: "source", status: "failed" });
  expect(f.calls).toEqual(["source:stop"]);
});

test("runtime replacement compares its previous generation without admitting stale writers", () => {
  const f = fixture();
  const old = f.saved();
  const next = {
    ...old,
    runtimePayload: {
      ...old.runtimePayload,
      claudeRuntime: {
        ...old.runtimePayload!.claudeRuntime!,
        runtimeGenerationId: "recovery-generation",
      },
    },
  };
  expect(() => f.service.persistRuntimeBinding(next)).toThrow("superseded");
  f.service.persistRuntimeBinding(next, { runtimeGenerationId: "source-generation" });
  expect(f.saved().runtimePayload?.claudeRuntime?.runtimeGenerationId).toBe("recovery-generation");
  expect(old.runtimePayload?.claudeRuntime?.runtimeGenerationId).toBe("source-generation");
  expect(() =>
    f.service.persistRuntimeBinding(old, { runtimeGenerationId: "source-generation" }),
  ).toThrow("superseded");
  expect(() =>
    f.service.persistRuntimeBinding(
      { ...next, providerInstanceId: "target" },
      { runtimeGenerationId: "recovery-generation" },
    ),
  ).toThrow("superseded");
});

test("a downstream publication failure cannot roll back an already persisted destination", async () => {
  const f = fixture();
  f.service.onEvent((event) => {
    if (event.providerInstanceId === "target") throw Error("private observer failure");
  });
  const pending = f.run();
  await f.entered.promise;
  f.ready.resolve(f.receipt);
  await expect(pending).rejects.toThrow("profile continued");
  expect(f.saved()).toMatchObject({
    providerInstanceId: "target",
    status: "running",
    adapterSessionId: "native",
  });
  expect(f.calls).not.toContain("target:stop");
});
