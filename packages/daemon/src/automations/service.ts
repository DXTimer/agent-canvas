import { randomUUID } from "node:crypto";
import type {
  AutomationDefinition,
  AutomationInput,
  AutomationRun,
  AutomationTarget,
  RuntimeEvent,
  SessionLaunchOperation,
} from "@agent-canvas/shared";
import {
  automationInputSchema,
  automationReportSchema,
} from "@agent-canvas/shared/schemas/automations";
import { httpError } from "../http";
import type { AutomationStore } from "./store";
import { nextAutomationOccurrence, validateAutomationSchedule } from "./schedule";
import { runAutomationPrecheck } from "./precheck";

export type AutomationExecution = {
  validateTarget(target: AutomationTarget): Promise<AutomationTarget>;
  workspace(target: AutomationTarget): Promise<string>;
  heartbeatReady(target: Extract<AutomationTarget, { kind: "heartbeat" }>): Promise<boolean>;
  launch(run: AutomationRun): Promise<SessionLaunchOperation>;
  getLaunch(id: string): SessionLaunchOperation;
  cancelLaunch(id: string): Promise<unknown>;
  submit(run: AutomationRun): Promise<void>;
  cancelSubmission(run: AutomationRun): Promise<void>;
  reconcile(run: AutomationRun): Promise<Partial<AutomationRun> | undefined>;
  cleanup?(run: AutomationRun): Promise<AutomationRun["cleanup"]>;
  reconcileCleanup?(run: AutomationRun): AutomationRun["cleanup"];
  notify?(run: AutomationRun): Promise<void>;
};

export function createAutomationService(options: {
  store: AutomationStore;
  hostId: string;
  execution: AutomationExecution;
  now?: () => string;
}) {
  const { store, execution } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const controllers = new Map<string, AbortController>();
  const work = new Map<string, Promise<void>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticking = false;
  let stopped = true;
  const final = new Set(["completed", "skipped", "failed", "cancelled", "needs_attention"]);

  function update(id: string, patch: Partial<AutomationRun>) {
    return store.saveRun({ ...store.run(id), ...patch, updatedAt: now() });
  }
  async function finish(id: string, patch: Partial<AutomationRun>) {
    let run = update(id, { ...patch, completedAt: now() });
    if (run.state === "completed" && execution.cleanup) {
      try {
        run = update(id, { cleanup: await execution.cleanup(run) });
      } catch (error) {
        run = update(id, { cleanup: { state: "retained", reason: String(error) } });
      }
    }
    if (
      (run.state === "failed" ||
        run.state === "needs_attention" ||
        run.result?.outcome === "needs_attention" ||
        (run.state === "completed" &&
          run.result?.outcome !== "no_change" &&
          run.definition.notifications !== "failures")) &&
      execution.notify
    )
      await execution.notify(run);
    const definition = store.get(run.automationId);
    if (
      ["completed", "failed"].includes(run.state) &&
      definition.maxStarts &&
      definition.starts >= definition.maxStarts &&
      ["active", "paused"].includes(definition.status)
    )
      await pause(definition.id, "completed", "Dispatch limit reached.");
    if (
      definition.schedule.kind === "once" &&
      !definition.nextRunAt &&
      definition.status === "active" &&
      run.source === "schedule" &&
      run.state !== "needs_attention"
    )
      store.save({ ...store.get(definition.id), status: "completed", updatedAt: now() });
    return run;
  }
  async function pause(id: string, status: AutomationDefinition["status"], reason?: string) {
    const definition = store.get(id);
    store.save({
      ...definition,
      status,
      ...(status === "completed" || status === "deleted" ? { nextRunAt: undefined } : {}),
      pauseReason: reason,
      updatedAt: now(),
    });
    for (const run of store.runs(id, true, 10_000)) {
      if (run.source === "manual" && status === "paused") continue;
      if (run.state === "running") continue;
      controllers.get(run.id)?.abort();
      if (run.launchId) {
        const launch = execution.getLaunch(run.launchId);
        if (launch.phase === "ready") continue;
        await execution.cancelLaunch(run.launchId);
      }
      if (run.submissionId) {
        try {
          await execution.cancelSubmission(run);
        } catch {
          continue;
        } // Durable conversation admission has already sent it.
      }
      await finish(run.id, { state: "cancelled", reason: reason ?? `Automation ${status}.` });
    }
    return store.get(id);
  }
  async function dispatch(id: string) {
    let run = store.run(id);
    try {
      const current = store.get(run.automationId);
      if (current.status !== "active" && run.source === "schedule") return;
      if (current.status === "completed" || current.status === "deleted") return;
      if (run.definition.expiresAt && Date.parse(run.definition.expiresAt) <= Date.parse(now())) {
        await finish(id, { state: "skipped", reason: "Automation expired." });
        await pause(current.id, "completed", "Automation expired.");
        return;
      }
      if (run.definition.maxStarts && current.starts >= run.definition.maxStarts) {
        await finish(id, { state: "skipped", reason: "Dispatch limit reached." });
        await pause(current.id, "completed", "Dispatch limit reached.");
        return;
      }
      const other = store
        .runs(current.id, true, 10_000)
        .find((candidate) => candidate.id !== id && candidate.state !== "queued");
      if (other) {
        if (run.definition.target.kind === "heartbeat") return;
        await finish(id, { state: "skipped", reason: "Previous job is still active." });
        return;
      }
      if (
        run.definition.target.kind === "heartbeat" &&
        !(await execution.heartbeatReady(run.definition.target))
      )
        return;
      if (final.has(store.run(id).state)) return;
      if (run.source === "schedule" && run.definition.target.kind === "job") {
        const allowance =
          run.definition.missedRuns?.policy === "latest"
            ? (run.definition.missedRuns.graceMinutes ?? 30) * 60_000
            : 60_000;
        if (Date.parse(now()) - Date.parse(run.dueAt) > allowance) {
          await finish(id, {
            state: "skipped",
            reason: "Occurrence became too late before dispatch.",
          });
          return;
        }
      }
      if (run.definition.precheck && !run.precheck) {
        const controller = new AbortController();
        controllers.set(id, controller);
        update(id, { state: "prechecking" });
        const precheck = await runAutomationPrecheck(
          run.definition.precheck.command,
          await execution.workspace(run.definition.target),
          run.definition.precheck.timeoutSeconds,
          controller.signal,
        );
        controllers.delete(id);
        if (final.has(store.run(id).state)) return;
        run = update(id, { precheck });
        if (precheck.exitCode === 1 && !precheck.timedOut) {
          await finish(id, { state: "skipped", reason: "Precheck reported no work." });
          return;
        }
        if (precheck.exitCode !== 0 || precheck.timedOut) {
          await finish(id, {
            state: "failed",
            reason: precheck.timedOut ? "Precheck timed out." : "Precheck failed.",
          });
          return;
        }
      }
      if (final.has(store.run(id).state)) return;
      if (store.get(current.id).status !== "active" && run.source === "schedule") return;
      const latestDefinition = store.get(current.id);
      if (latestDefinition.status === "completed" || latestDefinition.status === "deleted") return;
      const admitted = store
        .runs(current.id, true, 10_000)
        .find(
          (candidate) =>
            candidate.id !== id && ["dispatching", "running"].includes(candidate.state),
        );
      if (admitted) {
        if (run.definition.target.kind === "heartbeat") update(id, { state: "queued" });
        else await finish(id, { state: "skipped", reason: "Previous job is still active." });
        return;
      }
      if (run.definition.maxStarts && latestDefinition.starts >= run.definition.maxStarts) {
        await finish(id, { state: "skipped", reason: "Dispatch limit reached." });
        await pause(current.id, "completed", "Dispatch limit reached.");
        return;
      }
      // Count only actual admission attempts, after the precheck and busy guards.
      store.transaction(() => {
        const latest = store.get(current.id);
        store.save({ ...latest, starts: latest.starts + 1, updatedAt: now() });
        run = update(id, { state: "dispatching", startedAt: now() });
      });
      if (run.definition.target.kind === "job") {
        const launch = await execution.launch(run);
        update(id, { launchId: launch.id, sessionId: launch.reservedSessionId });
      } else {
        await execution.submit(run);
        if (!final.has(store.run(id).state)) update(id, { state: "running" });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!final.has(store.run(id).state)) await finish(id, { state: "failed", reason: message });
      if (run.definition.target.kind === "heartbeat")
        await pause(run.automationId, "paused", message);
    }
  }
  async function reconcile(run: AutomationRun) {
    if (run.launchId && run.state === "dispatching") {
      const launch = execution.getLaunch(run.launchId);
      if (launch.phase === "failed" || launch.phase === "canceled") {
        await finish(run.id, {
          state: launch.phase === "canceled" ? "cancelled" : "failed",
          reason: launch.error ?? launch.message,
        });
        return;
      }
      if (launch.phase !== "ready") return;
      run = update(run.id, {
        state: "running",
        sessionId: launch.sessionId ?? launch.reservedSessionId,
      });
    }
    const patch = await execution.reconcile(run);
    if (!patch) return;
    if (patch.state && final.has(patch.state)) {
      await finish(run.id, patch);
      if (patch.state === "needs_attention")
        await pause(run.automationId, "paused", patch.reason ?? "Delivery needs review.");
    } else update(run.id, patch);
  }
  async function tick() {
    if (ticking || stopped) return;
    ticking = true;
    try {
      for (const definition of store.list()) {
        if (
          definition.status === "active" &&
          definition.expiresAt &&
          Date.parse(definition.expiresAt) <= Date.parse(now())
        )
          await pause(definition.id, "completed", "Automation expired.");
      }
      store.reserveDue(now());
      if (execution.reconcileCleanup)
        for (const run of store.pendingCleanups()) {
          const cleanup = execution.reconcileCleanup(run);
          if (cleanup && cleanup.state !== run.cleanup?.state) update(run.id, { cleanup });
        }
      for (const run of store.runs(undefined, true, 10_000).reverse()) {
        if (work.has(run.id)) continue;
        if (run.state === "queued") {
          const queued = store
            .runs(run.automationId, true, 10_000)
            .filter((r) => r.state === "queued");
          if (
            queued.length > 1 &&
            run.definition.target.kind === "heartbeat" &&
            queued[0]?.id !== run.id
          ) {
            await finish(run.id, {
              state: "skipped",
              reason: "Heartbeat coalesced with latest pending wake-up.",
            });
            continue;
          }
          if (work.size >= 2) continue;
          const task = dispatch(run.id).finally(() => work.delete(run.id));
          work.set(run.id, task);
        } else if (run.state === "running" || run.state === "dispatching") {
          try {
            await reconcile(run);
          } catch (error) {
            const reason = `Run recovery needs review: ${error instanceof Error ? error.message : String(error)}`;
            await finish(run.id, { state: "needs_attention", reason });
            await pause(run.automationId, "paused", reason);
          }
        }
      }
    } finally {
      ticking = false;
    }
  }
  return {
    list: () => store.list(),
    get: store.get,
    runs: (id: string) => {
      store.get(id);
      return store.runs(id);
    },
    async create(raw: unknown, createdBySessionId?: string) {
      const input = parseInput(raw);
      validateAutomationSchedule(input.schedule);
      const timestamp = now();
      if (input.schedule.kind === "once" && Date.parse(input.schedule.at) <= Date.parse(timestamp))
        throw httpError(400, "Choose a future time for a one-time automation.");
      if (input.expiresAt && Date.parse(input.expiresAt) <= Date.parse(timestamp))
        throw httpError(400, "Choose a future expiry time.");
      const schedule =
        input.schedule.kind === "interval"
          ? { ...input.schedule, anchorAt: timestamp }
          : input.schedule;
      const target = await execution.validateTarget(input.target);
      const { enabled, ...values } = input;
      return store.save({
        ...values,
        target,
        schedule,
        id: randomUUID(),
        hostId: options.hostId,
        revision: 1,
        status: enabled === false ? "paused" : "active",
        starts: 0,
        nextRunAt: nextAutomationOccurrence(schedule, Date.parse(timestamp)),
        createdAt: timestamp,
        updatedAt: timestamp,
        createdBySessionId,
      });
    },
    async edit(id: string, raw: unknown, expectedRevision?: number) {
      const before = store.get(id);
      if (before.status === "deleted" || before.status === "completed")
        throw httpError(409, "Cannot edit a completed automation.");
      if (expectedRevision !== undefined && expectedRevision !== before.revision)
        throw httpError(409, "Automation changed. Reload before editing.");
      const input = parseInput(raw);
      if (
        input.target.kind !== before.target.kind ||
        (input.target.kind === "heartbeat" &&
          before.target.kind === "heartbeat" &&
          input.target.sessionId !== before.target.sessionId)
      )
        throw httpError(400, "Automation kind and heartbeat conversation cannot be changed.");
      if (input.target.kind === "heartbeat" && before.target.kind === "heartbeat") {
        if (
          input.target.nativeSessionId &&
          input.target.nativeSessionId !== before.target.nativeSessionId
        )
          throw httpError(400, "Heartbeat native conversation binding cannot be changed.");
        input.target.nativeSessionId = before.target.nativeSessionId;
      }
      validateAutomationSchedule(input.schedule);
      if (input.schedule.kind === "once" && Date.parse(input.schedule.at) <= Date.parse(now()))
        throw httpError(400, "Choose a future time for a one-time automation.");
      if (input.expiresAt && Date.parse(input.expiresAt) <= Date.parse(now()))
        throw httpError(400, "Choose a future expiry time.");
      const target = await execution.validateTarget(input.target);
      const schedule =
        input.schedule.kind === "interval"
          ? { ...input.schedule, anchorAt: before.createdAt }
          : input.schedule;
      const changedSchedule = JSON.stringify(schedule) !== JSON.stringify(before.schedule);
      const { enabled: _enabled, ...values } = input;
      return store.transaction(() => {
        const latest = store.get(id);
        if (
          latest.revision !== before.revision ||
          latest.status === "deleted" ||
          latest.status === "completed"
        )
          throw httpError(409, "Automation changed. Reload before editing.");
        return store.save({
          ...latest,
          ...values,
          precheck: input.precheck,
          missedRuns: input.missedRuns,
          maxStarts: input.maxStarts,
          expiresAt: input.expiresAt,
          notifications: input.notifications,
          target,
          schedule,
          revision: before.revision + 1,
          nextRunAt: changedSchedule
            ? nextAutomationOccurrence(schedule, Date.parse(now()))
            : before.nextRunAt,
          updatedAt: now(),
        });
      });
    },
    pause: (id: string) => pause(id, "paused"),
    complete: (id: string) => pause(id, "completed"),
    delete: (id: string) => pause(id, "deleted"),
    async resume(id: string) {
      const definition = store.get(id);
      if (definition.status !== "paused")
        throw httpError(409, "Only a paused automation can resume.");
      await execution.validateTarget(definition.target);
      const latest = store.get(id);
      if (latest.status !== "paused" || latest.revision !== definition.revision)
        throw httpError(409, "Automation changed. Reload before resuming.");
      return store.save({ ...latest, status: "active", pauseReason: undefined, updatedAt: now() });
    },
    runNow(id: string) {
      const run = store.reserveManual(id, now());
      void tick().catch((error) => console.error("Automation scheduler:", error));
      return run;
    },
    async report(raw: unknown, sessionId: string) {
      const report = automationReportSchema.parse(raw);
      const run = store.run(report.runId);
      if (run.sessionId !== sessionId)
        throw httpError(403, "Only the executing conversation can report this run.");
      if (run.state !== "running" && run.state !== "dispatching")
        throw httpError(409, "This run is no longer active.");
      update(run.id, { result: { outcome: report.outcome, summary: report.summary } });
      if (report.complete) await pause(run.automationId, "completed", report.summary);
      return store.run(run.id);
    },
    observe(event: RuntimeEvent) {
      if (
        event.parentThreadId ||
        !event.turnId ||
        (event.type !== "turn_started" && event.type !== "turn_finished")
      )
        return;
      for (const run of store.runs(undefined, true, 10_000)) {
        if (run.sessionId !== event.sessionId) continue;
        if (
          event.type === "turn_started" &&
          !run.providerTurnId &&
          (!run.submissionId || event.submissionId === run.submissionId)
        )
          update(run.id, {
            providerTurnId: event.turnId,
            ...(event.threadId && run.execution
              ? { execution: { ...run.execution, nativeSessionId: event.threadId } }
              : {}),
          });
      }
      void tick().catch((error) => console.error("Automation scheduler:", error));
    },
    tick,
    start() {
      stopped = false;
      for (const run of store.runs(undefined, true, 10_000)) {
        if (run.state === "prechecking")
          void finish(run.id, {
            state: "failed",
            reason: "Daemon stopped during precheck; command was not repeated.",
          }).catch((error) => console.error("Automation precheck recovery:", error));
      }
      timer ??= setInterval(() => {
        void tick().catch((error) => console.error("Automation scheduler:", error));
      }, 1000);
      timer.unref?.();
      void tick().catch((error) => console.error("Automation scheduler:", error));
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      for (const controller of controllers.values()) controller.abort();
      await Promise.allSettled(work.values());
    },
  };
}
export type AutomationService = ReturnType<typeof createAutomationService>;

function parseInput(raw: unknown): AutomationInput {
  const result = automationInputSchema.safeParse(raw);
  if (!result.success)
    throw httpError(
      400,
      result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
    );
  return result.data;
}
