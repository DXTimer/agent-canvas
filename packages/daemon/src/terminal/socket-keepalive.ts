/**
 * Liveness for a terminal WebSocket.
 *
 * Without this a socket that dies without a FIN — a laptop that sleeps, a NAT
 * or tailscale idle timer reaping a quiet connection — leaves the daemon
 * holding a peer it will never hear from again. That is not merely wasteful:
 * the dead client stays in `clientSizes`, and `applySmallestClientSize` keeps
 * the SHARED rmux window pinned to its grid, so one vanished viewer letterboxes
 * the session for everyone still watching.
 *
 * A session sitting at a prompt produces no output, which is exactly when a
 * connection is most likely to be reaped and least likely to be noticed, so
 * the ping is what keeps an idle terminal warm in the first place.
 *
 * Scope: this detects a peer that has stopped responding to OUR pings. It does
 * not help a browser whose own path died silently — browsers auto-pong but
 * expose no ping event, so nothing here reaches them until their TCP
 * retransmit timer gives up. Browsers are covered by `onPing`, which lets the
 * caller emit an application-level frame on the same tick — a browser can see
 * that even though it can never see the ping.
 */
import { TERMINAL_KEEPALIVE_INTERVAL_MS } from "@agent-canvas/shared";

/** Worst-case detection is two intervals, lining up with HOST_OFFLINE_MS. */
const DEFAULT_PING_INTERVAL_MS = TERMINAL_KEEPALIVE_INTERVAL_MS;

export type KeepaliveSocket = {
  ping(): void;
  terminate(): void;
  on(event: "pong", listener: () => void): unknown;
  off?(event: "pong", listener: () => void): unknown;
};

/**
 * Ping `socket` on an interval and terminate it if a whole interval passes with
 * no pong. Returns a stop function; call it from the socket's own close/error
 * cleanup so the timer cannot outlive the connection.
 *
 * `schedule` is a seam so the tick semantics can be tested a tick at a time
 * rather than against a real clock, which at a testable interval is racy.
 */
export function keepSocketAlive(
  socket: KeepaliveSocket,
  intervalMs: number = DEFAULT_PING_INTERVAL_MS,
  schedule: (tick: () => void, everyMs: number) => () => void = defaultSchedule,
  /** Called after each healthy ping, never on the terminate branch. */
  onPing?: () => void,
): () => void {
  let alive = true;
  const onPong = () => {
    alive = true;
  };
  socket.on("pong", onPong);

  const cancel = schedule(() => {
    if (!alive) {
      // Missed a full interval: terminate rather than close(). A graceful close
      // waits for a handshake this peer has already proven it will not send.
      socket.terminate();
      return;
    }
    alive = false;
    socket.ping();
    onPing?.();
  }, intervalMs);

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    cancel();
    socket.off?.("pong", onPong);
  };
}

function defaultSchedule(tick: () => void, everyMs: number): () => void {
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export const TERMINAL_PING_INTERVAL_MS = DEFAULT_PING_INTERVAL_MS;
