import type { SessionDisposition } from "@agent-canvas/shared";

export const FREQUENT_SESSION_LIMIT = 6;
export const FREQUENT_VISIT_DELAY_MS = 1_000;
export const FREQUENT_LIST_IDLE_MS = 10_000;
export const FREQUENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
const HALF_LIFE_MS = 3 * 24 * 60 * 60 * 1_000;
export const FREQUENT_STORAGE_KEY = "agent-canvas:frequent-sessions:v1";

export type FrequentSessionHistory = {
  version: 1;
  visits: Record<string, number[]>;
  orderedIds: string[];
};
type StorageLike = Pick<Storage, "getItem" | "setItem">;
export type FrequentSessionCandidate = {
  id: string;
  status: string;
  disposition?: SessionDisposition;
};

export function isFrequentSessionEligible(session: FrequentSessionCandidate) {
  return (
    !["done", "archived"].includes(session.status) &&
    session.disposition !== "done" &&
    session.disposition !== "discarded"
  );
}

function storage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function normalizeFrequentHistory(value: unknown, now: number): FrequentSessionHistory {
  const empty: FrequentSessionHistory = { version: 1, visits: Object.create(null), orderedIds: [] };
  if (!value || typeof value !== "object") return empty;
  const source = value as Partial<FrequentSessionHistory>;
  if (
    source.version !== 1 ||
    !source.visits ||
    typeof source.visits !== "object" ||
    Array.isArray(source.visits)
  )
    return empty;
  const visits: Record<string, number[]> = Object.create(null);
  for (const [id, times] of Object.entries(source.visits)) {
    if (!id || !Array.isArray(times)) continue;
    const retained = times.filter(
      (time): time is number =>
        typeof time === "number" &&
        Number.isFinite(time) &&
        time > now - FREQUENT_WINDOW_MS &&
        time <= now,
    );
    if (retained.length) visits[id] = retained;
  }
  const orderedIds = Array.isArray(source.orderedIds)
    ? [
        ...new Set(
          source.orderedIds.filter(
            (id): id is string => typeof id === "string" && (visits[id]?.length ?? 0) >= 3,
          ),
        ),
      ].slice(0, FREQUENT_SESSION_LIMIT)
    : [];
  return { version: 1, visits, orderedIds };
}

export function readFrequentSessions(
  explicit?: StorageLike | null,
  now = Date.now(),
): FrequentSessionHistory {
  try {
    const raw = storage(explicit)?.getItem(FREQUENT_STORAGE_KEY);
    return normalizeFrequentHistory(raw ? JSON.parse(raw) : null, now);
  } catch {
    return normalizeFrequentHistory(null, now);
  }
}

export function writeFrequentSessions(
  history: FrequentSessionHistory,
  explicit?: StorageLike | null,
) {
  try {
    storage(explicit)?.setItem(FREQUENT_STORAGE_KEY, JSON.stringify(history));
  } catch {
    /* Local preferences remain usable in memory. */
  }
}

export function frequentSessionScore(times: readonly number[], now: number) {
  return times.reduce((score, time) => score + 2 ** (-(now - time) / HALF_LIFE_MS), 0);
}

/** Unknown records are retained: a bounded/partial fleet page is not deletion evidence. */
export function reconcileFrequentSessions(
  history: FrequentSessionHistory,
  sessions: readonly FrequentSessionCandidate[],
  deletedIds: ReadonlySet<string>,
  now: number,
): FrequentSessionHistory {
  const next = normalizeFrequentHistory(history, now);
  const invalid = new Set(deletedIds);
  for (const session of sessions) if (!isFrequentSessionEligible(session)) invalid.add(session.id);
  for (const id of invalid) delete next.visits[id];
  let orderedIds = next.orderedIds.filter((id) => !invalid.has(id));
  const scores = new Map(
    Object.entries(next.visits)
      .filter(([, times]) => times.length >= 3)
      .map(([id, times]) => [id, frequentSessionScore(times, now)]),
  );
  // Candidates must be resolvable, but unknown incumbents survive a host outage.
  const present = new Set(sessions.filter(isFrequentSessionEligible).map((session) => session.id));
  const challengers = [...scores.keys()]
    .filter((id) => present.has(id) && !orderedIds.includes(id))
    .sort((a, b) => scores.get(b)! - scores.get(a)! || a.localeCompare(b));
  for (const id of challengers) {
    if (orderedIds.length < FREQUENT_SESSION_LIMIT) {
      orderedIds.push(id);
      continue;
    }
    const weakest = orderedIds.reduce((left, right) =>
      (scores.get(left) ?? 0) < (scores.get(right) ?? 0) ? left : right,
    );
    if (scores.get(id)! < (scores.get(weakest) ?? 0) * 1.25) break;
    orderedIds = orderedIds.filter((candidate) => candidate !== weakest);
    orderedIds.push(id);
  }
  return { ...next, orderedIds };
}

type VisitContext = {
  selectedId: string;
  selectedIds: readonly string[];
  viewingSession: boolean;
  query: string;
  foreground: boolean;
  sessions: readonly FrequentSessionCandidate[];
  deletedIds: ReadonlySet<string>;
};
type TrackerOptions = {
  context: () => VisitContext;
  publish: (ids: string[]) => void;
  history?: FrequentSessionHistory;
  storage?: StorageLike | null;
  now?: () => number;
  schedule: (callback: () => void, delay: number) => number;
  cancel: (timer: number) => void;
};

/** Owns only intentional visits; store updates can invalidate membership but never earn visits. */
export class FrequentSessionTracker {
  history: FrequentSessionHistory;
  private visitTimer?: number;
  private membershipTimer?: number;
  private pendingId = "";
  private lastInteraction = -Infinity;
  private now: () => number;
  constructor(private options: TrackerOptions) {
    this.now = options.now ?? Date.now;
    this.history = options.history ?? readFrequentSessions(options.storage, this.now());
  }
  interact() {
    this.lastInteraction = this.now();
    this.scheduleMembership();
  }
  open(id: string) {
    this.cancelVisit();
    this.interact();
    if (!this.options.context().foreground) return;
    this.pendingId = id;
    this.visitTimer = this.options.schedule(() => {
      this.visitTimer = undefined;
      const context = this.options.context();
      const session = context.sessions.find((candidate) => candidate.id === id);
      if (
        this.pendingId === id &&
        context.foreground &&
        context.viewingSession &&
        context.selectedId === id &&
        context.selectedIds.length === 1 &&
        session &&
        isFrequentSessionEligible(session) &&
        !context.deletedIds.has(id)
      ) {
        this.history = {
          ...normalizeFrequentHistory(this.history, this.now()),
          orderedIds: this.history.orderedIds,
        };
        (this.history.visits[id] ??= []).push(this.now());
        writeFrequentSessions(this.history, this.options.storage);
        this.scheduleMembership();
      }
      this.pendingId = "";
    }, FREQUENT_VISIT_DELAY_MS);
  }
  cancelVisit() {
    if (this.visitTimer !== undefined) this.options.cancel(this.visitTimer);
    this.visitTimer = undefined;
    this.pendingId = "";
  }
  sync() {
    const context = this.options.context();
    if (
      !context.foreground ||
      !context.viewingSession ||
      context.selectedId !== this.pendingId ||
      context.selectedIds.length !== 1
    )
      this.cancelVisit();
    const invalid = new Set(context.deletedIds);
    for (const session of context.sessions)
      if (!isFrequentSessionEligible(session)) invalid.add(session.id);
    const removed = Object.keys(this.history.visits).filter((id) => invalid.has(id));
    if (removed.length) {
      for (const id of removed) delete this.history.visits[id];
      this.commit({
        ...this.history,
        orderedIds: this.history.orderedIds.filter((id) => !invalid.has(id)),
      });
    }
  }
  refresh() {
    this.sync();
    this.scheduleMembership();
  }
  private scheduleMembership() {
    if (this.membershipTimer !== undefined) this.options.cancel(this.membershipTimer);
    this.membershipTimer = this.options.schedule(
      () => {
        this.membershipTimer = undefined;
        const context = this.options.context();
        if (!context.foreground || context.query.trim() || context.selectedIds.length > 1) return;
        this.commit(
          reconcileFrequentSessions(this.history, context.sessions, context.deletedIds, this.now()),
        );
      },
      Math.max(0, this.lastInteraction + FREQUENT_LIST_IDLE_MS - this.now()),
    );
  }
  private commit(next: FrequentSessionHistory) {
    const changed = next.orderedIds.join("\0") !== this.history.orderedIds.join("\0");
    this.history = next;
    writeFrequentSessions(next, this.options.storage);
    if (changed) this.options.publish([...next.orderedIds]);
  }
  dispose() {
    this.cancelVisit();
    if (this.membershipTimer !== undefined) this.options.cancel(this.membershipTimer);
    this.membershipTimer = undefined;
  }
}
