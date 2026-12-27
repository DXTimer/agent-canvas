import type { RuntimeEvent } from "@agent-canvas/shared";

export type ClaudeRelocationQuiesceOptions = {
  /** Awaited: ingesting the latest runtime files is asynchronous now. */
  history: () => Promise<RuntimeEvent[]> | RuntimeEvent[];
  interrupt: () => void;
  stop: () => void;
  waitForTranscriptStable: () => Promise<void>;
  interruptionReceipt?: () => Promise<string | undefined>;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  pollMs?: number;
  idleFenceMs?: number;
};

export function claudeTurnIsActive(history: RuntimeEvent[]): boolean {
  let active = false;
  let activeTurnId: string | undefined;
  const childWork = new Set<string>();
  const childThreads = new Set<string>();
  for (const event of history) {
    if (event.type === "child_work_status") {
      const key = JSON.stringify([event.threadId ?? "", event.workId]);
      if (event.status === "in_progress" || event.status === "paused") childWork.add(key);
      else childWork.delete(key);
      continue;
    }
    if (event.parentThreadId && event.threadId) {
      if (event.type === "turn_started") childThreads.add(event.threadId);
      if (
        event.type === "turn_finished" ||
        (event.type === "session_status" &&
          ["finished", "failed", "stopped"].includes(event.status))
      )
        childThreads.delete(event.threadId);
      continue;
    }
    if (event.parentThreadId) continue;
    if (event.type === "turn_started") {
      active = true;
      activeTurnId = event.turnId;
    }
    if (
      (event.type === "turn_finished" &&
        (!event.turnId || !activeTurnId || event.turnId === activeTurnId)) ||
      (event.type === "session_status" &&
        (event.status === "finished" || event.status === "failed" || event.status === "stopped"))
    ) {
      active = false;
    }
  }
  return active || childWork.size > 0 || childThreads.size > 0;
}

/**
 * Gracefully fences a Claude PTY before its relocation checkpoint is read.
 * An active turn must acknowledge Ctrl-C with a durable turn boundary; an idle
 * session can be stopped directly. Transcript stability is checked on both
 * sides of PTY shutdown so snapshotting cannot race Claude's final JSONL write.
 */
export async function quiesceClaudePtySession(
  options: ClaudeRelocationQuiesceOptions,
): Promise<void> {
  const sleep =
    options.sleep ??
    ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pollMs = options.pollMs ?? 100;
  const idleFenceMs = options.idleFenceMs ?? 1_000;
  const deadline = now() + timeoutMs;
  let stopped = false;
  let acceptedInterruptionReceipt: string | undefined;

  try {
    while (true) {
      if (claudeTurnIsActive(await options.history())) {
        const priorInterruptionReceipt = await options.interruptionReceipt?.();
        options.interrupt();
        while (claudeTurnIsActive(await options.history())) {
          const interruptionReceipt = await options.interruptionReceipt?.();
          if (interruptionReceipt && interruptionReceipt !== priorInterruptionReceipt) {
            acceptedInterruptionReceipt = interruptionReceipt;
            break;
          }
          if (now() >= deadline) {
            throw new Error("Claude Code did not reach a durable turn boundary before relocation.");
          }
          await sleep(pollMs);
        }
      }

      await options.waitForTranscriptStable();
      await sleep(idleFenceMs);
      if (now() >= deadline) {
        throw new Error("Claude Code input fence did not become idle before relocation.");
      }
      if (claudeTurnIsActive(await options.history())) {
        const receiptStillCurrent =
          acceptedInterruptionReceipt &&
          (await options.interruptionReceipt?.()) === acceptedInterruptionReceipt;
        if (!receiptStillCurrent) continue;
      }

      // A second stable read closes the gap between a delayed hook record and
      // the last inactive history sample. The daemon rejects new input for the
      // entire active relocation, so any activity found here predates the fence.
      await options.waitForTranscriptStable();
      if (!claudeTurnIsActive(await options.history())) break;
      if (
        acceptedInterruptionReceipt &&
        (await options.interruptionReceipt?.()) === acceptedInterruptionReceipt
      ) {
        break;
      }
    }

    options.stop();
    stopped = true;
    await options.waitForTranscriptStable();
  } catch (error) {
    if (!stopped) {
      try {
        options.stop();
      } catch {
        // Preserve the primary quiesce error. Rollback will report a failed
        // native resume separately if the terminal could not be stopped.
      }
    }
    throw error;
  }
}
