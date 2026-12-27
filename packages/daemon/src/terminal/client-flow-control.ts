/**
 * Per-client backpressure for terminal output.
 *
 * The PTY is never paused. Its `onData` also drives the terminal log, event
 * ingestion and the canonical runtime stream, and one session's output fans out
 * to every connected client — so throttling at the source would stall recording
 * and punish fast viewers for one slow one. Instead each client gets a bounded
 * queue here. A viewer that stops keeping up queues alone, and if it falls far
 * enough behind its backlog is dropped and replaced with a fresh snapshot of
 * the authoritative screen, which rmux can regenerate at any time.
 *
 * Accounting is in UTF-16 code units of the terminal text, excluding any
 * negotiated transport envelope; `string.length` is what the client parses
 * and acknowledges.
 */

import type { TerminalSnapshot } from "./terminal-backend-types";

type SnapshotProvider = () => TerminalSnapshot | undefined | Promise<TerminalSnapshot | undefined>;
type OutputFrame = { data: string | Uint8Array; units: number; sequence?: number };

const HIGH_WATER_UNITS = 1_048_576;
const LOW_WATER_UNITS = 262_144;
const PENDING_CAP_UNITS = 8_388_608;

/** What this needs from a `ws` socket, narrowed so tests can fake it. */
export type FlowControlSocket = {
  readonly readyState: number;
  readonly OPEN: number;
  send(data: string | Uint8Array): void;
};

export const TERMINAL_FLOW_CONTROL_LIMITS = {
  highWaterUnits: HIGH_WATER_UNITS,
  lowWaterUnits: LOW_WATER_UNITS,
  pendingCapUnits: PENDING_CAP_UNITS,
} as const;

/**
 * Sent in place of the dropped backlog when the backend cannot regenerate a
 * screen (node-pty has no snapshot; rmux does). Losing output silently would be
 * worse than saying so.
 */
export const DROPPED_OUTPUT_MARKER = "\r\n\x1b[0m[output dropped: client too slow]\r\n";

export class TerminalClientChannel {
  private readonly socket: FlowControlSocket;
  private readonly getResyncSnapshot: SnapshotProvider;
  private readonly encodeOutput: (text: string) => string | Uint8Array;
  private queue: OutputFrame[] = [];
  private resyncing = false;
  private snapshotSequence = -1;
  private queuedUnits = 0;
  private unackedUnits = 0;
  private overflowed = false;
  private disposed = false;
  /**
   * Flow control arms only once a client has acked at least once. A client that
   * never acks — an older build, a test, a CLI attaching to the socket — keeps
   * exactly today's raw-send behaviour rather than silently stalling behind a
   * high-water mark it will never clear.
   */
  private ackAware = false;

  constructor(options: {
    socket: FlowControlSocket;
    getResyncSnapshot?: SnapshotProvider;
    encodeOutput?: (text: string) => string | Uint8Array;
  }) {
    this.socket = options.socket;
    this.getResyncSnapshot = options.getResyncSnapshot ?? (() => undefined);
    this.encodeOutput = options.encodeOutput ?? ((text) => text);
  }

  get stats() {
    return {
      ackAware: this.ackAware,
      queuedUnits: this.queuedUnits,
      unackedUnits: this.unackedUnits,
      overflowed: this.overflowed,
    };
  }

  send(text: string, sequence?: number) {
    if (this.disposed || !text) return;
    if (sequence !== undefined && sequence <= this.snapshotSequence) return;
    if (this.overflowed) return; // backlog already abandoned; a resync will follow
    // Capture geometry when output is queued, not when a slow viewer drains it.
    const frame = { data: this.encodeOutput(text), units: text.length, sequence };
    if (this.resyncing) {
      this.enqueue(frame);
      return;
    }
    if (!this.ackAware) {
      this.writeThrough(frame.data);
      return;
    }
    if (!this.queue.length && this.unackedUnits < HIGH_WATER_UNITS) {
      this.unackedUnits += text.length;
      this.writeThrough(frame.data);
      return;
    }
    this.enqueue(frame);
  }

  /** Hold live output until the snapshot's sequence boundary is known. */
  resync(provider: SnapshotProvider = this.getResyncSnapshot, dropped = false): Promise<boolean> {
    if (this.disposed || this.resyncing) return Promise.resolve(false);
    this.resyncing = true;
    this.overflowed = false;
    const finish = (snapshot: TerminalSnapshot | undefined) => {
      this.resyncing = false;
      if (this.disposed) return false;
      if (this.overflowed) {
        // Output exceeded the cap during capture. This frame is already stale;
        // keep the bounded-overflow path rather than lose post-snapshot bytes.
        this.drain();
        return false;
      }
      if (snapshot) {
        const text = typeof snapshot === "string" ? snapshot : snapshot.data;
        if (typeof snapshot !== "string") {
          this.snapshotSequence = Math.max(this.snapshotSequence, snapshot.sequence);
          this.queue = this.queue.filter(
            (frame) => frame.sequence === undefined || frame.sequence > this.snapshotSequence,
          );
          this.queuedUnits = this.queue.reduce((sum, frame) => sum + frame.units, 0);
        }
        this.queue.unshift({
          data: this.encodeOutput(text),
          units: text.length,
          sequence: typeof snapshot === "string" ? undefined : snapshot.sequence,
        });
        this.queuedUnits += text.length;
      } else if (dropped) {
        this.queue.unshift({
          data: this.encodeOutput(DROPPED_OUTPUT_MARKER),
          units: DROPPED_OUTPUT_MARKER.length,
        });
        this.queuedUnits += DROPPED_OUTPUT_MARKER.length;
      }
      this.drain();
      return Boolean(snapshot);
    };
    try {
      const snapshot = provider();
      return snapshot instanceof Promise
        ? snapshot.then(finish, () => finish(undefined))
        : Promise.resolve(finish(snapshot));
    } catch {
      return Promise.resolve(finish(undefined));
    }
  }

  ack(units: number) {
    if (this.disposed) return;
    this.ackAware = true;
    if (Number.isFinite(units) && units > 0) {
      this.unackedUnits = Math.max(0, this.unackedUnits - units);
    }
    this.drain();
  }

  dispose() {
    this.disposed = true;
    this.queue = [];
    this.queuedUnits = 0;
  }

  private enqueue(frame: OutputFrame) {
    this.queue.push(frame);
    this.queuedUnits += frame.units;
    if (this.queuedUnits <= PENDING_CAP_UNITS) return;
    // Too far behind to be worth catching up frame by frame: abandon the
    // backlog and wait to hand this client a fresh screen instead.
    this.queue = [];
    this.queuedUnits = 0;
    this.overflowed = true;
  }

  private drain() {
    if (this.resyncing || this.disposed) return;
    while (this.queue.length && (!this.ackAware || this.unackedUnits < HIGH_WATER_UNITS)) {
      const next = this.queue.shift()!;
      this.queuedUnits -= next.units;
      if (this.ackAware) this.unackedUnits += next.units;
      this.writeThrough(next.data);
    }
    if (!this.overflowed || this.unackedUnits >= LOW_WATER_UNITS) return;
    void this.resync(this.getResyncSnapshot, true);
  }

  private writeThrough(text: string | Uint8Array) {
    if (this.socket.readyState !== this.socket.OPEN) return;
    this.socket.send(text);
  }
}
