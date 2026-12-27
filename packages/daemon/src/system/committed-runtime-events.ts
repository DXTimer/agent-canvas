import type { RuntimeEvent } from "@agent-canvas/shared";

/** Only the durable ingestion owner publishes. Historical reads never enter this bus. */
export function createCommittedRuntimeEvents() {
  const listeners = new Set<(event: RuntimeEvent) => void>();
  return {
    onEvent(listener: (event: RuntimeEvent) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish(event: RuntimeEvent) {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch (error) {
          console.error("Committed runtime consumer failed.", error);
        }
      }
    },
  };
}
