/**
 * The connection half of a terminal pane: one logical link to a session's PTY,
 * across however many WebSockets that takes.
 *
 * A pane used to own a single socket for its whole life. When that socket died
 * while the pane was on screen — a daemon restart, a laptop waking, a NAT or
 * tailscale idle timer reaping a connection that had gone quiet — nothing
 * reconnected it. Sends are guarded on `readyState === OPEN`, so every
 * keystroke after that was dropped in silence while the terminal kept taking
 * focus and showing a cursor. The only recovery was reloading the page.
 *
 * Reconnecting is safe because the daemon primes a new connection with a fresh
 * rmux snapshot at the client's fitted grid, and writing a regenerated screen
 * into a live Ghostty is already the shipped resync path (see the overflow
 * handling in the daemon's `client-flow-control`). So the terminal, its
 * scrollback and its renderer outlive the socket underneath them.
 *
 * Reconnecting on a close event is not enough on its own. A socket can also go
 * HALF-OPEN: the path dies without either side sending a FIN, so the browser
 * never fires `close`, `readyState` stays OPEN, and every `send` succeeds into
 * the void. Measured in the shipped app: 44 frames discarded over a minute with
 * no banner and no recovery, and only a page reload fixed it. The daemon's ping
 * loop cannot help, because a browser can never observe a WebSocket ping. So
 * the link also watches for silence past the daemon's keepalive cadence and
 * drops the socket itself, which routes into the ordinary reconnect path below.
 *
 * Kept free of Ghostty and the DOM, like `terminalFlowControl`, so the retry
 * policy can be tested directly instead of through a rendered pane.
 */
import { TERMINAL_LINK_STALL_MS } from "@agent-canvas/shared";

const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;
const STABLE_MS = 30_000;
const FIRST_OUTPUT_MS = 10_000;
/** ±25%, so many panes reconnecting after one daemon restart do not synchronize. */
const JITTER_RATIO = 0.25;

/** The first attempt index whose nominal delay already reaches the cap. */
const MAX_ATTEMPT = Math.ceil(Math.log2(MAX_DELAY_MS / BASE_DELAY_MS));

const WS_OPEN = 1;
export type LinkState = "connecting" | "open" | "reconnecting";

/**
 * The union of the event shapes the link reads, kept loose enough that a real
 * `WebSocket` (whose listeners are typed per event) satisfies it structurally.
 */
export type LinkSocketEvent = { data?: unknown; code?: number };

/** Only what the link touches, so tests can supply a fake without a DOM. */
export type LinkSocket = {
  readonly readyState: number;
  binaryType: "blob" | "arraybuffer";
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(): void;
  addEventListener(type: string, listener: (event: LinkSocketEvent) => void): void;
  removeEventListener(type: string, listener: (event: LinkSocketEvent) => void): void;
};

export type TerminalSocketLinkOptions<S extends LinkSocket> = {
  /** Build a new socket. Called once per connection attempt. */
  open: () => S;
  /** The socket just opened. Rebind anything bound to a specific connection. */
  onOpen: (socket: S) => void;
  onMessage: (data: unknown) => void;
  /**
   * Whether a closed connection should be retried. The pane answers "am I still
   * on screen and undisposed" — a cached-but-unmounted pane is not worth a
   * reconnect, and says so by returning false.
   */
  shouldReconnect: () => boolean;
  /** `shouldReconnect` said no: the caller drops the entry. Called at most once. */
  onAbandon: () => void;
  /**
   * Silence longer than this on an OPEN socket means the link is dead. Defaults
   * to three daemon keepalives.
   */
  staleAfterMs?: number;
  /** A transport open/keepalive is not proof that the terminal is attached. */
  requireOutput?: boolean;
  /** Test seams. */
  schedule?: (fn: () => void, delayMs: number) => unknown;
  cancel?: (handle: unknown) => void;
  random?: () => number;
  now?: () => number;
};

export type TerminalSocketLink = {
  /** The current socket, or null between attempts. */
  current(): LinkSocket | null;
  state(): LinkState;
  /** Sends when the connection is OPEN and drops otherwise — one place, so no
   *  call site has to re-derive the guard. Returns whether it went out. */
  send(data: string | Uint8Array<ArrayBuffer>): boolean;
  subscribe(listener: (state: LinkState) => void): () => void;
  dispose(): void;
};

export function createTerminalSocketLink<S extends LinkSocket>(
  options: TerminalSocketLinkOptions<S>,
): TerminalSocketLink {
  const schedule = options.schedule ?? ((fn, delayMs) => setTimeout(fn, delayMs));
  const cancel = options.cancel ?? ((handle) => clearTimeout(handle as never));
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const staleAfterMs = options.staleAfterMs ?? TERMINAL_LINK_STALL_MS;

  const listeners = new Set<(state: LinkState) => void>();
  let socket: S | null = null;
  let state: LinkState = "connecting";
  let attempt = 0;
  let retryHandle: unknown;
  let disposed = false;
  let abandoned = false;
  let detach: (() => void) | undefined;
  let staleHandle: unknown;
  let lastActivityAt = 0;
  let openedAt = 0;
  let terminalReadyAt: number | undefined;

  const cancelStaleCheck = () => {
    if (staleHandle === undefined) return;
    cancel(staleHandle);
    staleHandle = undefined;
  };

  const setState = (next: LinkState) => {
    if (state === next) return;
    state = next;
    for (const listener of listeners) listener(state);
  };

  const delayForAttempt = () => {
    const exponential = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
    const jitter = 1 + (random() * 2 - 1) * JITTER_RATIO;
    return Math.min(MAX_DELAY_MS, Math.round(exponential * jitter));
  };

  const abandon = () => {
    if (abandoned) return;
    abandoned = true;
    options.onAbandon();
  };

  const connect = () => {
    if (disposed) return;
    // Stability belongs to one socket, including attempts that never open.
    terminalReadyAt = undefined;
    lastActivityAt = 0;
    openedAt = 0;
    const next = options.open();
    socket = next;

    /**
     * The socket is gone (closed by the peer, or dropped by us as stale).
     * Shared so a stall takes exactly the same recovery path as a real close.
     */
    const lostSocket = () => {
      cancelStaleCheck();
      if (!options.shouldReconnect()) {
        abandon();
        return;
      }
      // No close code is treated as terminal, and none is special-cased into a
      // longer wait either.
      //
      // 1008 in particular is NOT a permanent rejection: the daemon sends it
      // for "Host is not paired", which a remote host passes through on every
      // pairing flap — measured at 4 of 8 connection attempts on a healthy
      // tailscale peer, clearing on the next 10s heartbeat. Treating it as
      // terminal would permanently kill the terminal of the session the user is
      // waiting on; jumping it to the 30s cap would leave that terminal dead
      // for 30s after the host had already recovered, which is what the bug
      // actually felt like. Ordinary backoff retries at 1s and still reaches
      // the cap after a handful of failures, so a genuinely unpaired host is
      // not hammered. A session that is really gone gets its pane unmounted by
      // the UI, and `shouldReconnect` ends the retries then.
      // Delay for the attempt we are ABOUT to make, so the first retry waits the
      // base delay rather than double it; then advance for the one after.
      // A short-lived open must not reset backoff. Require received traffic
      // across a stable interval, rather than elapsed time on a half-open link.
      if (terminalReadyAt !== undefined && lastActivityAt - terminalReadyAt >= STABLE_MS)
        attempt = 0;
      const delayMs = delayForAttempt();
      attempt = Math.min(attempt + 1, MAX_ATTEMPT);
      setState("reconnecting");
      retryHandle = schedule(() => {
        retryHandle = undefined;
        // The pane may have gone off-screen while the timer was pending.
        if (disposed) return;
        if (!options.shouldReconnect()) {
          abandon();
          return;
        }
        connect();
      }, delayMs);
    };

    const checkStale = () => {
      staleHandle = undefined;
      if (disposed || socket !== next) return;
      if (options.requireOutput && terminalReadyAt === undefined) {
        const waitingMs = now() - openedAt;
        if (waitingMs < FIRST_OUTPUT_MS) {
          staleHandle = schedule(checkStale, FIRST_OUTPUT_MS - waitingMs);
          return;
        }
      } else {
        const silentMs = now() - lastActivityAt;
        if (silentMs < staleAfterMs) {
          // Traffic arrived while the timer was pending: wait out the remainder
          // rather than re-arming a whole fresh window.
          staleHandle = schedule(checkStale, staleAfterMs - silentMs);
          return;
        }
      }
      // OPEN but silent past the daemon's keepalive floor. Nothing else will
      // act: a half-open socket may never deliver a close event, so drop it
      // here and let the ordinary reconnect path resync the screen.
      detach?.();
      detach = undefined;
      socket = null;
      try {
        next.close();
      } catch {
        // Already gone; the reconnect below is what matters.
      }
      lostSocket();
    };

    const markActivity = () => {
      lastActivityAt = now();
      if (staleHandle === undefined)
        staleHandle = schedule(
          checkStale,
          options.requireOutput && terminalReadyAt === undefined ? FIRST_OUTPUT_MS : staleAfterMs,
        );
    };

    const handleOpen = (): void => {
      if (disposed || socket !== next) return;
      openedAt = now();
      terminalReadyAt = options.requireOutput ? undefined : openedAt;
      markActivity();
      if (!options.requireOutput) setState("open");
      options.onOpen(next);
    };
    const handleMessage = (event: LinkSocketEvent) => {
      if (disposed || socket !== next) return;
      lastActivityAt = now();
      const data = event.data;
      const hasOutput =
        typeof data === "string"
          ? data.length > 0
          : data instanceof ArrayBuffer || ArrayBuffer.isView(data)
            ? data.byteLength > 0
            : typeof Blob !== "undefined" && data instanceof Blob && data.size > 0;
      if (hasOutput && terminalReadyAt === undefined) {
        terminalReadyAt = now();
        setState("open");
      }
      options.onMessage(event.data);
    };
    const handleClose = () => {
      if (disposed || socket !== next) return;
      cancelStaleCheck();
      detach?.();
      detach = undefined;
      socket = null;
      lostSocket();
    };

    next.addEventListener("open", handleOpen);
    next.addEventListener("message", handleMessage);
    next.addEventListener("close", handleClose);
    detach = () => {
      next.removeEventListener("open", handleOpen);
      next.removeEventListener("message", handleMessage);
      next.removeEventListener("close", handleClose);
    };
  };

  connect();

  return {
    current: () => socket,
    state: () => state,
    send(data) {
      if (!socket || socket.readyState !== WS_OPEN) return false;
      // Resize/acks may establish a connection; input waits for a real screen.
      if (options.requireOutput && state !== "open" && typeof data !== "string") return false;
      socket.send(data);
      return true;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelStaleCheck();
      if (retryHandle !== undefined) cancel(retryHandle);
      retryHandle = undefined;
      detach?.();
      detach = undefined;
      socket?.close();
      socket = null;
      listeners.clear();
    },
  };
}

export const TERMINAL_RECONNECT_BASE_DELAY_MS = BASE_DELAY_MS;
export const TERMINAL_RECONNECT_MAX_DELAY_MS = MAX_DELAY_MS;
export const TERMINAL_RECONNECT_JITTER_RATIO = JITTER_RATIO;
export const TERMINAL_RECONNECT_STABLE_MS = STABLE_MS;
export const TERMINAL_FIRST_OUTPUT_MS = FIRST_OUTPUT_MS;
