import { expect, test } from "bun:test";
import type { ApprovalLifecycleRecord } from "@agent-canvas/shared";
import { FleetStore } from "./store";

const approval: ApprovalLifecycleRecord = {
  sessionId: "s1",
  approvalId: "a",
  bindingId: "binding",
  providerInstanceId: "codex",
  providerKind: "codex-cli",
  requestId: "native",
  tool: "write",
  requestedAt: "2026-09-13T00:00:00.000Z",
  sequence: 1,
  state: "pending",
};
const replay = () =>
  Response.json({ events: [], lastSequence: 1, reset: true, approvals: [approval] });

test("background approval refresh preserves ready/error states and delivery fences until the result arrives", async () => {
  const original = globalThis.fetch;
  const store = new FleetStore();
  let release!: (response: Response) => void;
  const hold = () => {
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        release = resolve;
      })) as unknown as typeof fetch;
  };
  try {
    hold();
    const initial = store.seedRuntimeEvents("s1", { background: true });
    expect(store.approvalRecovery.s1.status).toBe("loading");
    release(replay());
    await initial;

    hold();
    const refresh = store.seedRuntimeEvents("s1", { background: true });
    expect(store.approvalRecovery.s1.status).toBe("ready");
    store.fenceApproval("s1", "a", "uncertain");
    release(replay());
    await refresh;
    expect(store.approvalRecovery.s1.blocked.a).toBe("uncertain");

    hold();
    const failure = store.seedRuntimeEvents("s1", { background: true });
    release(Response.json({ error: "Offline" }, { status: 503 }));
    await failure;
    expect(store.approvalRecovery.s1.status).toBe("error");
    const failed = store.approvalRecovery.s1;
    hold();
    const retry = store.seedRuntimeEvents("s1", { background: true });
    expect(store.approvalRecovery.s1).toBe(failed);
    release(replay());
    await retry;
    expect(store.approvalRecovery.s1).toEqual({ status: "ready", error: undefined, blocked: {} });

    hold();
    const reconnect = store.seedRuntimeEvents("s1");
    const releaseReconnect = release;
    expect(store.approvalRecovery.s1.status).toBe("loading");
    const poll = store.seedRuntimeEvents("s1", { background: true });
    expect(store.approvalRecovery.s1.status).toBe("loading");
    release(replay());
    await poll;
    // The older reconnect request must not restore stale state after this read.
    releaseReconnect(Response.json({ error: "Older failure" }, { status: 503 }));
    await reconnect;
    expect(store.approvalRecovery.s1.status).toBe("ready");
  } finally {
    globalThis.fetch = original;
    store.disconnect();
  }
});

test("failed replay is visible; only a read started after the uncertainty fence can clear it", async () => {
  const original = globalThis.fetch;
  const store = new FleetStore();
  try {
    globalThis.fetch = (async () => replay()) as unknown as typeof fetch;
    await store.seedRuntimeEvents("s1");
    expect(store.approvalRecovery.s1.status).toBe("ready");
    let release!: (response: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        release = resolve;
      })) as unknown as typeof fetch;
    const oldRead = store.seedRuntimeEvents("s1");
    expect(store.approvalRecovery.s1.status).toBe("loading");
    store.fenceApproval("s1", "a", "uncertain");
    release(replay());
    await oldRead;
    expect(store.approvalRecovery.s1.blocked.a).toBe("uncertain");
    globalThis.fetch = (async () => {
      throw new Error("Offline");
    }) as unknown as typeof fetch;
    await store.seedRuntimeEvents("s1");
    expect(store.approvalRecovery.s1).toMatchObject({
      status: "error",
      error: "Offline",
      blocked: { a: "uncertain" },
    });
    globalThis.fetch = (async () => replay()) as unknown as typeof fetch;
    await store.seedRuntimeEvents("s1");
    expect(store.approvalRecovery.s1).toEqual({ status: "ready", error: undefined, blocked: {} });
    store.fenceApproval("s1", "a", "sending");
    await store.seedRuntimeEvents("s1");
    expect(store.approvalRecovery.s1.blocked.a).toBe("sending");
  } finally {
    globalThis.fetch = original;
    store.disconnect();
  }
});

test("an older successful read cannot overwrite a newer replay failure", async () => {
  const original = globalThis.fetch;
  const store = new FleetStore();
  try {
    let release!: (response: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        release = resolve;
      })) as unknown as typeof fetch;
    const oldRead = store.seedRuntimeEvents("s1");
    globalThis.fetch = (async () => {
      throw new Error("Newer read failed");
    }) as unknown as typeof fetch;
    await store.seedRuntimeEvents("s1");
    release(replay());
    await oldRead;
    expect(store.approvalRecovery.s1.status).toBe("error");
    expect(store.approvalRecovery.s1.error).toBe("Newer read failed");
  } finally {
    globalThis.fetch = original;
    store.disconnect();
  }
});
