import { afterEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { renderToStaticMarkup } from "react-dom/server";
import {
  deltaMatchesRuntimeEventFilter,
  RUNTIME_EVENT_FILTER_NONE,
  type RuntimeEvent,
  type SessionRecord,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../../../daemon/src/db/schema";
import { createLoopbackDbClient } from "../../../daemon/src/db/worker/db-client";
import { createPersistentRuntimeEventBuffer } from "../../../daemon/src/sessions/runtime-event-persistence";
import { publishRuntimeEventDeltas } from "../../../daemon/src/sessions/runtime-event-deltas";
import {
  insertProviderInstance,
  insertSession,
  upsertProviderSessionBinding,
} from "../../../daemon/src/sessions/store";
import { emptyFleetSnapshot } from "../data/fleet-snapshot-state";
import { FleetStore } from "../data/store";
import { currentSessionsForStore, memoStats } from "./fleet-store-selectors";
import { buildSessionListProjection } from "./session-selection";
import { SessionActivitySignals } from "./SessionActivitySignals";

afterEach(() => setSystemTime());

test("agent and command completions reach unopened Frequent and grouped rows through the production publisher and filter", async () => {
  const at = (second: number) => `2026-10-18T00:00:${String(second).padStart(2, "0")}.000Z`;
  setSystemTime(new Date(at(10)));
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const store = new FleetStore();
  const make = (id: string): SessionRecord => ({
    id,
    title: id,
    prompt: "",
    hostId: "host",
    contextId: "ctx",
    runtimeAdapter: "claude-code",
    adapterSessionId: `original-${id}`,
    placement: { ownerHostId: "host", epoch: 0 },
    runtimeAttachment: { state: "attached", recoverable: true },
    status: "running",
    createdAt: at(0),
    updatedAt: at(0),
  });
  const ids = ["target-frequent", "target-grouped"];
  const sessions = ids.map(make);
  insertProviderInstance(db, {
    id: "claude",
    kind: "claude-code",
    transport: "claude-pty",
    hostId: "host",
    label: "Claude",
    enabled: true,
    config: {},
    createdAt: at(0),
    updatedAt: at(0),
  });
  for (const session of sessions) {
    insertSession(db, session);
    upsertProviderSessionBinding(db, {
      sessionId: session.id,
      providerInstanceId: "claude",
      adapterSessionId: `continued-${session.id}`,
      status: "running",
    });
  }
  store.loaded = true;
  store.snapshot = {
    ...emptyFleetSnapshot,
    sessions: [...sessions, ...Array.from({ length: 198 }, (_, index) => make(`quiet-${index}`))],
  };
  const buffer = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db), 2);
  let sequence = 0;
  const actions: Parameters<typeof publishRuntimeEventDeltas>[1] = {
    decorateSession: (session) => ({
      ...session,
      runtimeAttachment: { state: "attached", recoverable: true },
    }),
    onStatusChanged() {},
    emit(delta) {
      if (deltaMatchesRuntimeEventFilter(delta, RUNTIME_EVENT_FILTER_NONE)) store.applyDelta(delta);
    },
  };
  const deliver = async (sessionId: string, fields: Record<string, unknown>) => {
    const result = await buffer.commit({
      sessionId,
      providerInstanceId: "claude",
      providerKind: "claude-code",
      threadId: `original-${sessionId}`,
      timestamp: at(2),
      eventId: `event-${++sequence}`,
      ...fields,
    } as RuntimeEvent);
    if (result.inserted) publishRuntimeEventDeltas(result, actions);
    return result;
  };
  const counts = (sessionId: string, agents: number, commands: number) => {
    const rows = currentSessionsForStore(store);
    const projection = buildSessionListProjection({
      sessions: rows,
      query: "target",
      frequentSessionIds: [ids[0]!],
    });
    const row =
      sessionId === ids[0]
        ? projection.frequentSessions[0]!
        : projection.projectGroups.flatMap((group) =>
            group.statuses.flatMap((status) => status.sessions),
          )[0]!;
    expect(row.id).toBe(sessionId);
    const html = renderToStaticMarkup(
      <SessionActivitySignals status={row.status} label={row.status} activity={row.activity} />,
    );
    if (agents || commands) {
      expect(row.status).toBe("progress");
      expect(row.activity).toMatchObject({ main: false, agents, commands });
    } else {
      expect(row.status).toBe("review");
      expect(row.activity).toBeUndefined();
    }
    expect(
      html.includes(`aria-label="${agents} ${agents === 1 ? "agent" : "agents"} running"`),
    ).toBe(agents > 0);
    expect(
      html.includes(
        `aria-label="${commands} background ${commands === 1 ? "command" : "commands"} running"`,
      ),
    ).toBe(commands > 0);
    expect(html).not.toContain('aria-label="Main agent working"');
  };
  try {
    currentSessionsForStore(store);
    for (const id of ids) {
      await deliver(id, { type: "turn_started", turnId: "root-turn", timestamp: at(0) });
      await deliver(id, {
        type: "turn_finished",
        turnId: "root-turn",
        stopReason: "end_turn",
        timestamp: at(1),
      });
      for (const [workId, workKind] of [
        ["agent-a", "subagent"],
        ["agent-b", "subagent"],
        ["command-a", "background"],
        ["command-b", "background"],
      ]) {
        await deliver(id, {
          type: "child_work_status",
          workId,
          workKind,
          status: "in_progress",
          threadId: `continued-${id}`,
        });
      }
      // The hook and native async result describe the same agent, even after continuation.
      await deliver(id, {
        type: "child_work_status",
        workId: "agent-a",
        workKind: "subagent",
        status: "in_progress",
        timestamp: at(3),
      });
      counts(id, 2, 2);
      const misses = memoStats.misses,
        hits = memoStats.hits;
      const finishedAgent = await deliver(id, {
        type: "child_work_status",
        workId: "agent-a",
        workKind: "subagent",
        status: "completed",
        timestamp: at(4),
      });
      counts(id, 1, 2);
      expect(memoStats.misses - misses).toBe(1);
      expect(memoStats.hits - hits).toBe(199);
      await deliver(id, {
        type: "child_work_status",
        workId: "command-a",
        workKind: "background",
        status: "completed",
        timestamp: at(5),
        threadId: `another-continuation-${id}`,
      });
      counts(id, 1, 1);
      await deliver(id, {
        type: "child_work_status",
        workId: "agent-b",
        workKind: "subagent",
        status: "failed",
        timestamp: at(6),
      });
      counts(id, 0, 1);
      const oldSummary = store.snapshot.sessions.find(
        (session) => session.id === id,
      )!.runtimeSummary!;
      await deliver(id, {
        type: "child_work_status",
        workId: "command-b",
        workKind: "background",
        status: "cancelled",
        timestamp: at(7),
      });
      counts(id, 0, 0);
      expect((await buffer.commit(finishedAgent.event)).inserted).toBe(false);
      expect(
        (
          await deliver(id, {
            type: "child_work_status",
            workId: "agent-a",
            workKind: "subagent",
            status: "in_progress",
            timestamp: at(3),
            threadId: `continued-${id}`,
          })
        ).inserted,
      ).toBe(false);
      // An older checkpoint arriving after the completion cannot restore its count.
      actions.emit({
        kind: "session_activity",
        sessionId: id,
        hostId: "host",
        placementEpoch: 0,
        summary: oldSummary,
      });
      counts(id, 0, 0);
    }
  } finally {
    store.disconnect();
    db.close();
  }
});
