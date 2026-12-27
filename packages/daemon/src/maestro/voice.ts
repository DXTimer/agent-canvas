import { randomUUID } from "node:crypto";
import type { MaestroUtterance, MaestroVoiceLease } from "@agent-canvas/shared";
import { httpError } from "../http";

export function createMaestroVoice(options: {
  now?: () => number;
  onUtterance: (utterance: MaestroUtterance) => Promise<void>;
}) {
  const now = options.now ?? Date.now;
  const leases = new Map<string, MaestroVoiceLease>();
  const utterances = new Map<string, MaestroUtterance>();
  const pending = new Map<
    string,
    { resolve: (value: MaestroUtterance) => void; timer: ReturnType<typeof setTimeout> }
  >();
  function settle(id: string, state: MaestroUtterance["state"], error?: string) {
    const item = utterances.get(id);
    if (!item || ["completed", "interrupted", "error"].includes(item.state)) return;
    const updated = { ...item, state, error };
    utterances.set(id, updated);
    if (state === "started") return;
    const waiter = pending.get(id);
    if (waiter) {
      clearTimeout(waiter.timer);
      pending.delete(id);
      waiter.resolve(updated);
    }
  }
  function end(sessionId: string) {
    const lease = leases.get(sessionId);
    leases.delete(sessionId);
    if (lease)
      for (const item of utterances.values())
        if (item.leaseId === lease.id) settle(item.id, "interrupted");
  }
  function lease(sessionId: string) {
    const item = leases.get(sessionId);
    if (item && Date.parse(item.expiresAt) <= now()) {
      end(sessionId);
      return undefined;
    }
    return item;
  }
  function assertLease(sessionId: string, leaseId: string, clientId: string) {
    const current = lease(sessionId);
    if (!current || current.id !== leaseId || current.clientId !== clientId)
      throw httpError(409, "Voice ownership changed or expired.");
    return current;
  }
  const timer = setInterval(() => {
    for (const id of leases.keys()) lease(id);
  }, 1000);
  timer.unref();
  return {
    lease,
    start(sessionId: string, clientId: string, takeover = false) {
      const current = lease(sessionId);
      if (current && current.clientId !== clientId && !takeover)
        throw httpError(409, "Voice is active in another client. Explicit takeover is required.");
      if (current?.clientId === clientId) return current;
      end(sessionId);
      const value = {
        id: randomUUID(),
        sessionId,
        clientId,
        expiresAt: new Date(now() + 30_000).toISOString(),
      };
      leases.set(sessionId, value);
      return value;
    },
    heartbeat(sessionId: string, leaseId: string, clientId: string) {
      const updated = {
        ...assertLease(sessionId, leaseId, clientId),
        expiresAt: new Date(now() + 30_000).toISOString(),
      };
      leases.set(sessionId, updated);
      return updated;
    },
    end(sessionId: string, leaseId: string, clientId: string) {
      assertLease(sessionId, leaseId, clientId);
      end(sessionId);
    },
    transfer(from: string, to: string) {
      const current = lease(from);
      if (!current) return;
      end(from);
      const updated = {
        ...current,
        id: randomUUID(),
        sessionId: to,
        expiresAt: new Date(now() + 30_000).toISOString(),
      };
      leases.set(to, updated);
      return updated;
    },
    cancel(sessionId: string) {
      for (const item of utterances.values())
        if (item.sessionId === sessionId) settle(item.id, "interrupted");
    },
    acknowledge(
      sessionId: string,
      leaseId: string,
      clientId: string,
      id: string,
      state: "started" | "completed" | "interrupted" | "error",
      error?: string,
      epoch?: number,
    ) {
      assertLease(sessionId, leaseId, clientId);
      const item = utterances.get(id);
      if (
        !item ||
        item.sessionId !== sessionId ||
        item.leaseId !== leaseId ||
        (epoch !== undefined && item.epoch !== epoch)
      )
        throw httpError(409, "Speech acknowledgment is stale.");
      if (["completed", "interrupted", "error"].includes(item.state) && item.state !== state)
        throw httpError(409, "Speech acknowledgment is stale.");
      if (state === "completed" && item.state === "pending")
        throw httpError(409, "Playback has not acknowledged its actual start.");
      settle(id, state, error);
      return utterances.get(id)!;
    },
    utterances(sessionId: string) {
      return [...utterances.values()].filter((item) => item.sessionId === sessionId).slice(-50);
    },
    async speak(sessionId: string, epoch: number, text: string, signal?: AbortSignal) {
      const current = lease(sessionId);
      if (!current) return { state: "unavailable" as const };
      if (signal?.aborted) return { state: "interrupted" as const };
      const item: MaestroUtterance = {
        id: randomUUID(),
        sessionId,
        epoch,
        leaseId: current.id,
        text,
        state: "pending",
        createdAt: new Date(now()).toISOString(),
      };
      utterances.set(item.id, item);
      // Bound retained text independently of the number of sessions visited.
      for (const old of [...utterances.values()]
        .filter((u) => !pending.has(u.id))
        .slice(0, Math.max(0, utterances.size - 200)))
        utterances.delete(old.id);
      const completion = new Promise<MaestroUtterance>((resolve) => {
        const timer = setTimeout(
          () => settle(item.id, "error", "Playback did not complete within five minutes."),
          300_000,
        );
        timer.unref();
        pending.set(item.id, { resolve, timer });
      });
      const abort = () => settle(item.id, "interrupted");
      signal?.addEventListener("abort", abort, { once: true });
      try {
        await options.onUtterance(item);
        return await completion;
      } catch (error) {
        settle(item.id, "error", String(error));
        throw error;
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    },
    dispose() {
      clearInterval(timer);
      for (const id of leases.keys()) end(id);
    },
  };
}
