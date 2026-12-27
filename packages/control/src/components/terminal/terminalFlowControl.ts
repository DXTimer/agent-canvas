/**
 * The client half of terminal flow control.
 *
 * Receiving a frame does not mean the engine has parsed it. The pane credits
 * output after Ghostty's synchronous write returns, allowing the daemon to
 * bound each viewer's backlog independently of the paint schedule.
 *
 * Acks are batched — one frame per quantum rather than per write — with a
 * trailing timer so a final partial batch still drains when output goes quiet.
 */

const ACK_QUANTUM_UNITS = 65_536;
const ACK_TRAILING_MS = 1_000;

export type AckSocket = {
  readonly readyState: number;
  send(data: string): void;
};

export function createTerminalAckTracker(socket: AckSocket, options?: { openState?: number }) {
  const openState = options?.openState ?? 1; // WebSocket.OPEN
  let pending = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const flush = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (disposed || pending <= 0) return;
    const units = pending;
    pending = 0;
    if (socket.readyState !== openState) return;
    try {
      socket.send(JSON.stringify({ type: "ack", units }));
    } catch {
      // A closing socket is not worth surfacing; the daemon drops the client.
    }
  };

  return {
    onParsed(units: number) {
      if (disposed || !Number.isFinite(units) || units <= 0) return;
      pending += units;
      if (pending >= ACK_QUANTUM_UNITS) {
        flush();
        return;
      }
      if (timer === undefined) {
        timer = setTimeout(flush, ACK_TRAILING_MS);
      }
    },
    dispose() {
      disposed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      pending = 0;
    },
  };
}

export const TERMINAL_ACK_QUANTUM_UNITS = ACK_QUANTUM_UNITS;
export const TERMINAL_ACK_TRAILING_MS = ACK_TRAILING_MS;
