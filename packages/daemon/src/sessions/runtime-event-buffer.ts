import type { RuntimeEvent } from "@agent-canvas/shared";

// Default cap for the per-session RuntimeEvent ring buffer. Large enough to
// reconstruct a rich timeline for a long-running turn, bounded so a single
// session cannot grow daemon memory without limit.
export const RUNTIME_EVENT_BUFFER_CAP = 2000;

/**
 * How many sessions may hold a buffer at once.
 *
 * The per-session cap bounded one session; nothing bounded the number of
 * sessions, and the only eviction was on session DELETE. So the daemon grew
 * with sessions-ever-viewed and never gave the memory back: measured against a
 * real database, resident memory went from 160MB after boot to 267MB after
 * touching 78 sessions — about 1.4MB each, held forever.
 *
 * Bounded by session count rather than by bytes because eviction is cheap and
 * exact here: the buffer is a cache in front of SQLite, and a dropped session
 * rehydrates from the persisted rows the next time it is touched. Fifty is far
 * above what a client actually reads — the timeline shows one session at a time
 * — and far below the fleet sizes that made this grow.
 */
export const RUNTIME_EVENT_BUFFER_MAX_SESSIONS = 50;

/**
 * A bounded, in-memory, per-session buffer of the canonical `RuntimeEvent`
 * stream. Populated by the single `providerService.onEvent` consumer that also
 * broadcasts each event over SSE, so a client reconnecting (page reload, session
 * re-selection) can backfill the rich timeline that SSE alone cannot replay.
 *
 * IN-MEMORY only: a daemon restart empties it. For cross-restart durability this
 * buffer is fronted by `createPersistentRuntimeEventBuffer`
 * (runtime-event-persistence.ts), which write-through-persists each event to
 * SQLite and hydrates the cache from the DB on first access after a restart. The
 * persisted audit log stays the separate `NormalizedEventRecord` path (unchanged).
 *
 * Oldest events are evicted first once a session exceeds `cap`.
 */
export function createRuntimeEventBuffer(
  cap: number = RUNTIME_EVENT_BUFFER_CAP,
  options: {
    maxSessions?: number;
    /**
     * Called with a session whose buffer was dropped to stay within
     * `maxSessions`. The caller MUST use this to forget any belief that the
     * session is already loaded: a layer that caches "hydrated" separately would
     * otherwise serve an empty timeline for a session whose events are still on
     * disk.
     */
    onEvict?: (sessionId: string) => void;
  } = {},
) {
  const maxSessions = options.maxSessions ?? RUNTIME_EVENT_BUFFER_MAX_SESSIONS;
  // Insertion order is the recency order: touching a session re-inserts it at
  // the end, so the first key is always the least recently used.
  const buffers = new Map<string, RuntimeEvent[]>();

  const touch = (sessionId: string, events: RuntimeEvent[]) => {
    buffers.delete(sessionId);
    buffers.set(sessionId, events);
    while (buffers.size > maxSessions) {
      const oldest = buffers.keys().next().value;
      if (oldest === undefined) break;
      buffers.delete(oldest);
      options.onEvict?.(oldest);
    }
  };

  return {
    /** Append one event to its session buffer, evicting the oldest past `cap`. */
    append(event: RuntimeEvent) {
      const existing = buffers.get(event.sessionId);
      if (!existing) {
        touch(event.sessionId, [event]);
        return;
      }
      existing.push(event);
      if (existing.length > cap) existing.splice(0, existing.length - cap);
      touch(event.sessionId, existing);
    },

    /** Ordered oldest->newest snapshot for a session (empty if none buffered). */
    list(sessionId: string): RuntimeEvent[] {
      const events = buffers.get(sessionId);
      if (!events) return [];
      // Reading counts as use: a session being watched must not be evicted
      // because another one is noisier.
      touch(sessionId, events);
      return events.slice();
    },

    /** Drop a session's buffer entirely (called on session delete/cleanup). */
    clear(sessionId: string) {
      buffers.delete(sessionId);
    },

    /** Current buffered count for a session (0 if none) — testing/introspection. */
    size(sessionId: string): number {
      return buffers.get(sessionId)?.length ?? 0;
    },

    /** How many sessions currently hold a buffer — testing/introspection. */
    sessions(): number {
      return buffers.size;
    },
  };
}

export type RuntimeEventBuffer = ReturnType<typeof createRuntimeEventBuffer>;
