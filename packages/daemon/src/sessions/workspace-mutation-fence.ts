import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { httpError } from "../http";

/** Synchronous admission fence shared by every provider and review mutation. */
export function createWorkspaceMutationFence() {
  const active = new Set<string>();
  const tails = new Map<string, Promise<unknown>>();
  function key(path: string) {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  }
  return {
    assertInputAllowed(path: string) {
      if (active.has(key(path)))
        throw httpError(
          409,
          "A workspace review operation is in progress. Wait for it to finish before sending input.",
        );
    },
    async run<T>(path: string, action: () => Promise<T>): Promise<T> {
      const id = key(path),
        previous = tails.get(id) ?? Promise.resolve();
      const next = previous
        .catch(() => undefined)
        .then(async () => {
          active.add(id);
          try {
            return await action();
          } finally {
            active.delete(id);
          }
        });
      tails.set(id, next);
      try {
        return await next;
      } finally {
        if (tails.get(id) === next) tails.delete(id);
      }
    },
  };
}
