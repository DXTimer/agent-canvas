import type {
  RuntimeEvent,
  RuntimeEventsResponse,
  SequencedRuntimeEvent,
} from "@agent-canvas/shared";
import type { DbClient } from "../db/worker/db-client";
import {
  RUNTIME_EVENT_BUFFER_CAP,
  RUNTIME_EVENT_BUFFER_MAX_SESSIONS,
} from "./runtime-event-buffer";
import type { SessionStoreDatabase } from "./store";

export const RUNTIME_REPLAY_SESSION_BYTES = 4 * 1024 * 1024;
export const RUNTIME_REPLAY_TOTAL_BYTES = 32 * 1024 * 1024;
type ReplayEntry = SequencedRuntimeEvent & { bytes: number };
type ReplayWindow = { events: ReplayEntry[]; bytes: number };

/** Durable conversation admission with a bounded, transient incremental replay cache.
 * Restart/eviction repairs from semantic snapshots, never by retaining every delta in SQLite.
 * The db argument remains for existing embedders; serving reads use the supplied reader worker.
 */
export function createPersistentRuntimeEventBuffer(
  _db: SessionStoreDatabase,
  client: DbClient,
  cap = RUNTIME_EVENT_BUFFER_CAP,
  reader: DbClient = client,
) {
  const windows = new Map<string, ReplayWindow>();
  let totalBytes = 0;
  let revision = 0;
  function drop(sessionId: string) {
    totalBytes -= windows.get(sessionId)?.bytes ?? 0;
    windows.delete(sessionId);
  }
  function adopt(event: RuntimeEvent, sequence: number) {
    let window = windows.get(event.sessionId);
    const previous = window?.events.at(-1)?.sequence;
    if (previous !== undefined && sequence <= previous) return;
    if (previous !== undefined && sequence !== previous + 1) {
      drop(event.sessionId);
      window = undefined;
    }
    window ??= { events: [], bytes: 0 };
    const bytes = Buffer.byteLength(JSON.stringify(event));
    window.events.push({ event, sequence, bytes });
    window.bytes += bytes;
    totalBytes += bytes;
    while (window.events.length > cap || window.bytes > RUNTIME_REPLAY_SESSION_BYTES) {
      const removed = window.events.shift()!;
      window.bytes -= removed.bytes;
      totalBytes -= removed.bytes;
    }
    windows.delete(event.sessionId);
    windows.set(event.sessionId, window);
    while (
      windows.size > RUNTIME_EVENT_BUFFER_MAX_SESSIONS ||
      totalBytes > RUNTIME_REPLAY_TOTAL_BYTES
    )
      drop(windows.keys().next().value!);
  }
  const result = {
    adopt,
    async commit(event: RuntimeEvent) {
      const committed = await client.call("append_runtime_event", {
        event,
        ...(process.env.AGENT_CANVAS_RUNTIME_BENCHMARK_DIR ? { measureWrites: true } : {}),
      });
      if (committed.inserted) adopt(committed.event, committed.sequence);
      return committed;
    },
    async append(event: RuntimeEvent): Promise<number> {
      return (await result.commit(event)).sequence;
    },
    /** Internal recovery consumers need retained facts, independent of cache retention. */
    list(sessionId: string): Promise<RuntimeEvent[]> {
      return reader.call("read_retained_runtime_events", { sessionId, limit: cap });
    },
    async replay(sessionId: string, afterSequence?: number): Promise<RuntimeEventsResponse> {
      for (let attempt = 0; attempt < 3; attempt++) {
        const before = revision;
        const snapshot = await reader.call("read_runtime_snapshot", {
          sessionId,
          limit: cap,
          includeEvents: afterSequence === undefined,
        });
        if (before !== revision) continue;
        const window = windows.get(sessionId);
        const first = window?.events[0]?.sequence;
        const last = window?.events.at(-1)?.sequence;
        if (
          afterSequence !== undefined &&
          afterSequence <= snapshot.lastSequence &&
          (afterSequence === snapshot.lastSequence ||
            (first !== undefined &&
              last !== undefined &&
              afterSequence >= first - 1 &&
              last >= snapshot.lastSequence))
        ) {
          if (window) {
            windows.delete(sessionId);
            windows.set(sessionId, window);
          }
          return {
            ...snapshot,
            reset: false,
            events: (window?.events ?? [])
              .filter(
                (item) => item.sequence > afterSequence && item.sequence <= snapshot.lastSequence,
              )
              .map(({ event, sequence }) => ({ event, sequence })),
          };
        }
        if (afterSequence === undefined) return snapshot;
        const reset = await reader.call("read_runtime_snapshot", { sessionId, limit: cap });
        if (before === revision) return reset;
      }
      throw new Error("Conversation changed during replay; retry its snapshot.");
    },
    invalidate(sessionId: string) {
      revision++;
      drop(sessionId);
    },
    async clear(sessionId: string) {
      result.invalidate(sessionId);
      await client.call("clear_runtime_events", { sessionId });
      result.invalidate(sessionId);
    },
    size(sessionId: string) {
      return windows.get(sessionId)?.events.length ?? 0;
    },
  };
  return result;
}

export type PersistentRuntimeEventBuffer = ReturnType<typeof createPersistentRuntimeEventBuffer>;
