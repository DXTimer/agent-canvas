import type { RuntimeEvent } from "@agent-canvas/shared";
import type { SerialQueue } from "./serial-queue";

/** Local responses and recovered snapshots share native event persistence order. */
export function createAwaitedRuntimeEventIngress(options: {
  queue: SerialQueue;
  activeTurn: (sessionId: string) => string | undefined;
  ingest: (event: RuntimeEvent) => Promise<void>;
  beforeSubmit?: (sessionId: string) => void;
}) {
  return (event: RuntimeEvent, expectedActiveTurnId?: string): Promise<void> =>
    new Promise((resolve, reject) => {
      options.beforeSubmit?.(event.sessionId);
      options.queue.push(async () => {
        try {
          if (
            expectedActiveTurnId === undefined ||
            options.activeTurn(event.sessionId) === expectedActiveTurnId
          )
            await options.ingest(event);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
}
