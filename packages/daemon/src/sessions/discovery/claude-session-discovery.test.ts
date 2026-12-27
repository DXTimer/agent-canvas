import { describe, expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { createClaudeSessionDiscovery } from "./claude-session-discovery";
import type { ClaudeTelemetryRecord } from "./claude-telemetry-readers";

const CONFIG = "/tmp/claude-discovery-profile";
const native = "native-id";
function record(extra: Partial<ClaudeTelemetryRecord> = {}): ClaudeTelemetryRecord {
  return {
    nativeSessionId: native,
    pid: 123,
    kind: "interactive",
    status: "busy",
    processVerified: true,
    ...extra,
  };
}
function fixture(observationThreadId?: string) {
  let now = 1_800_000_000_000;
  let registry = [record()];
  let agents = [record({ processVerified: false })];
  let registryError = false;
  let agentsError = false;
  const events: Extract<RuntimeEvent, { type: "runtime_observation" }>[] = [];
  const service = createClaudeSessionDiscovery({
    hostId: "host-a",
    profiles: [{ configDir: CONFIG }],
    now: () => now,
    managedSessions: () => [
      { sessionId: "canvas-id", nativeSessionId: native, configDir: CONFIG, observationThreadId },
    ],
    emitObservation: (event) => {
      events.push(event);
    },
    readRegistry: async () => {
      if (registryError) throw new Error("private output");
      return registry;
    },
    readAgents: async () => {
      if (agentsError) throw new Error("private output");
      return agents;
    },
  });
  return {
    service,
    events,
    advance(ms: number) {
      now += ms;
    },
    registry(records: ClaudeTelemetryRecord[]) {
      registry = records;
    },
    agents(records: ClaudeTelemetryRecord[]) {
      agents = records;
    },
    failRegistry() {
      registryError = true;
    },
    failAgents() {
      agentsError = true;
    },
    now: () => now,
  };
}

describe("Claude session discovery", () => {
  test("roster reads stay bounded as the telemetry result grows", async () => {
    let reads = 0;
    const records = Array.from({ length: 100 }, (_, index) =>
      record({ nativeSessionId: `native-${index}` }),
    );
    const service = createClaudeSessionDiscovery({
      hostId: "host-a",
      profiles: [{ configDir: CONFIG }],
      managedSessions: () => {
        reads += 1;
        return records.map((row) => ({
          sessionId: `canvas-${row.nativeSessionId}`,
          nativeSessionId: row.nativeSessionId!,
          configDir: CONFIG,
        }));
      },
      readRegistry: async () => records,
      emitObservation: () => {},
    });
    try {
      await service.refreshRegistry();
      expect(reads).toBe(2); // profile enrollment and reconciliation
      reads = 0;
      const snapshot = service.snapshot();
      expect(snapshot.sessions).toHaveLength(100);
      expect(snapshot.sessions.every((session) => session.managedSessionId)).toBe(true);
      expect(reads).toBe(1);
    } finally {
      service.stop();
    }
  });

  test("joins registry and CLI metadata and managed IDs within their profile", async () => {
    const f = fixture();
    f.registry([record({ updatedAt: f.now(), version: "2.1.278", tmux: "pane" })]);
    f.agents([
      record({ waitingFor: "user_input" }),
      record({
        nativeSessionId: undefined,
        backgroundId: "background-only",
        kind: "background",
        state: "blocked",
        status: undefined,
        pid: undefined,
      }),
    ]);
    await f.service.refreshRegistry();
    await f.service.refreshAgents();
    expect(f.service.snapshot().sessions).toHaveLength(2);
    expect(
      f.service.snapshot().sessions.find((row) => row.nativeSessionId === native),
    ).toMatchObject({
      version: "2.1.278",
      waitingFor: "user_input",
      managedSessionId: "canvas-id",
      processVerified: true,
      stale: false,
    });
    expect(
      f.events.some(
        (event) => event.attention?.kind === "input" && event.attention.state === "waiting",
      ),
    ).toBe(true);
  });

  test("never joins identical native IDs across profiles", async () => {
    const events: RuntimeEvent[] = [];
    const service = createClaudeSessionDiscovery({
      hostId: "host-a",
      profiles: [{ configDir: CONFIG }, { configDir: "/tmp/other-profile" }],
      managedSessions: () => [
        { sessionId: "managed-other", nativeSessionId: native, configDir: "/tmp/other-profile" },
      ],
      emitObservation: (event) => {
        events.push(event);
      },
      readRegistry: async (profile) => [
        record({ status: profile.configDir === CONFIG ? "busy" : "idle" }),
      ],
      readAgents: async () => [],
    });
    await service.refreshRegistry();
    const sessions = service.snapshot().sessions;
    expect(new Set(sessions.map((row) => row.id)).size).toBe(2);
    expect(sessions.find((row) => row.configDir === CONFIG)?.managedSessionId).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ activity: "idle", sessionId: "managed-other" });
  });

  test("fresh registry activity wins over the slower interactive CLI state", async () => {
    const f = fixture();
    f.agents([record({ status: "idle", waitingFor: "permission" })]);
    await f.service.refreshRegistry();
    await f.service.refreshAgents();
    expect(f.events.filter((event) => event.activity).map((event) => event.activity)).toEqual([
      "running",
    ]);
    expect(f.events.find((event) => event.attention)?.attention?.kind).toBe("approval");
  });

  test("new registry transitions suppress obsolete CLI waits without resolving them", async () => {
    const f = fixture();
    f.agents([record({ waitingFor: "question" })]);
    await f.service.refreshRegistry();
    await f.service.refreshAgents();
    f.events.length = 0;
    f.advance(31_000);
    f.registry([record({ statusUpdatedAt: f.now() })]);
    await f.service.refreshRegistry();
    expect(f.events.every((event) => !event.attention)).toBe(true);
    expect(f.service.snapshot().sessions[0]).toMatchObject({ status: "busy" });
    expect(f.service.snapshot().sessions[0]?.waitingFor).toBeUndefined();
    expect(f.service.snapshot().sessions[0]?.state).toBeUndefined();
    f.agents([record()]);
    await f.service.refreshAgents();
    expect(f.events.find((event) => event.attention)?.attention?.state).toBe("resolved");
  });

  test("failed or missing roster reads retain data without inventing idle or clearing input", async () => {
    const f = fixture();
    f.agents([record({ waitingFor: "input" })]);
    await f.service.refreshRegistry();
    await f.service.refreshAgents();
    f.events.length = 0;
    f.failRegistry();
    f.failAgents();
    f.advance(3_000);
    await f.service.refreshRegistry();
    await f.service.refreshAgents();
    expect(f.events).toHaveLength(1);
    expect(f.events[0]).toMatchObject({ activity: "unavailable", source: "claude-registry" });
    expect(f.service.snapshot().sessions[0]).toMatchObject({
      stale: true,
      processVerified: false,
    });
    expect(f.service.snapshot().sessions[0]?.waitingFor).toBeUndefined();
    expect(JSON.stringify(f.service.snapshot())).not.toContain("private output");

    const missing = fixture();
    await missing.service.refreshRegistry();
    missing.events.length = 0;
    missing.registry([]);
    await missing.service.refreshRegistry();
    expect(missing.events).toHaveLength(1);
    expect(missing.events[0]?.activity).toBe("unavailable");
    expect(missing.service.snapshot().sessions[0]?.stale).toBe(true);
  });

  test("does not accept unverified interactive CLI status or PID mismatch as authoritative", async () => {
    const f = fixture();
    f.registry([]);
    f.agents([record({ waitingFor: "input" })]);
    await f.service.refreshRegistry();
    await f.service.refreshAgents();
    expect(f.events).toEqual([]);
    f.registry([record({ pid: 999 })]);
    await f.service.refreshRegistry();
    expect(f.events.every((event) => !event.attention)).toBe(true);
  });

  test("background sessions supply native activity and attention without a registry process", async () => {
    const f = fixture();
    f.registry([]);
    f.agents([record({ kind: "background", state: "blocked", status: undefined, pid: undefined })]);
    await f.service.refreshAgents();
    expect(f.events.some((event) => event.activity === "idle")).toBe(true);
    expect(f.events.some((event) => event.attention?.state === "waiting")).toBe(true);
    expect(f.events.every((event) => event.type === "runtime_observation")).toBe(true);
  });

  test("unknown provider states remain unknown and duplicate native process identities are not trusted", async () => {
    const f = fixture();
    f.registry([record({ status: "unrecognized" })]);
    await f.service.refreshRegistry();
    expect(f.events[0]?.activity).toBe("unknown");
    f.events.length = 0;
    f.registry([record({ pid: 1 }), record({ pid: 2 })]);
    await f.service.refreshRegistry();
    expect(f.events).toHaveLength(1);
    expect(f.events[0]?.activity).toBe("unavailable");
    expect(f.service.snapshot().sessions[0]?.processVerified).toBe(false);
  });

  test("a live continued native shell reports independent work on its logical root", async () => {
    const f = fixture("original-root");
    f.registry([record({ status: "shell" })]);
    await f.service.refreshRegistry();
    expect(f.events[0]).toMatchObject({
      activity: "running",
      workKind: "background",
      threadId: "original-root",
      source: "claude-registry",
    });
  });

  test("coalesces overlapping refreshes and suppresses callbacks after stop", async () => {
    let calls = 0;
    let finish!: (records: ClaudeTelemetryRecord[]) => void;
    const events: RuntimeEvent[] = [];
    const service = createClaudeSessionDiscovery({
      hostId: "host-a",
      profiles: [{ configDir: CONFIG }],
      managedSessions: () => [
        { sessionId: "canvas-id", nativeSessionId: native, configDir: CONFIG },
      ],
      emitObservation: (event) => {
        events.push(event);
      },
      readRegistry: () => {
        calls++;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    const first = service.refreshRegistry();
    const second = service.refreshRegistry();
    expect(first).toBe(second);
    expect(calls).toBe(1);
    service.stop();
    finish([record()]);
    await first;
    expect(events).toEqual([]);
    expect(service.snapshot().sessions).toEqual([]);
  });
});
