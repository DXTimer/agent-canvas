import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrateGitHubWorkflowTriggerReconciliation } from "../db/schema-migrations";
import type { GitHubWorkflowTriggerReconcileCursor } from "./github-trigger-adapter";
import {
  createGitHubTriggerReconciliationStore,
  createGitHubTriggerReconciliationWorker,
} from "./github-trigger-reconciliation";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function databaseFile(name: string) {
  const root = mkdtempSync(join(tmpdir(), `agent-canvas-github-reconcile-${name}-`));
  roots.push(root);
  return join(root, "state.sqlite");
}

function open(file: string, now: () => string) {
  const db = new Database(file, { create: true });
  migrateGitHubWorkflowTriggerReconciliation(db);
  const store = createGitHubTriggerReconciliationStore({ db, now });
  return { db, store };
}

function at(millis: number) {
  return new Date(Date.parse("2026-09-09T00:00:00.000Z") + millis).toISOString();
}

const cursor: GitHubWorkflowTriggerReconcileCursor = {
  pullRequestPage: 3,
  pullRequestIndex: 7,
  lifecyclePage: 2,
  phase: "lifecycle",
};

describe("durable GitHub trigger reconciliation", () => {
  test("persists an exact incomplete cursor across restart and clears it only after completion", () => {
    const file = databaseFile("cursor-restart");
    let clock = at(0);
    const first = open(file, () => clock);
    const registered = first.store.registerIntegration("github-repo-1");
    expect(registered).toMatchObject({
      lastOutcome: "never",
      nextRunAt: at(0),
    });
    expect(registered.resultComplete).toBeUndefined();
    const claim = first.store.claimDue({ owner: "poller-1", leaseMs: 10_000 })!;
    expect(
      first.store.recordSuccess({
        integrationId: claim.integrationId,
        owner: "poller-1",
        claimGeneration: claim.claimGeneration,
        result: { complete: false, nextCursor: cursor },
        completeIntervalMs: 60_000,
      }),
    ).toMatchObject({
      status: "scheduled",
      lastOutcome: "incomplete",
      resultComplete: false,
      cursor,
      nextRunAt: at(0),
    });
    first.db.close();

    const restarted = open(file, () => clock);
    const resumed = restarted.store.claimDue({ owner: "poller-2", leaseMs: 10_000 })!;
    expect(resumed).toMatchObject({ cursor, resultComplete: false, claimGeneration: 2 });
    clock = at(100);
    const completed = restarted.store.recordSuccess({
      integrationId: resumed.integrationId,
      owner: "poller-2",
      claimGeneration: resumed.claimGeneration,
      result: { complete: true },
      completeIntervalMs: 60_000,
    });
    expect(completed).toMatchObject({
      lastOutcome: "complete",
      resultComplete: true,
      nextRunAt: at(60_100),
    });
    expect(completed.cursor).toBeUndefined();
    restarted.db.close();
  });

  test("reclaims a crashed lease after restart and fences stale cursor advancement", () => {
    const file = databaseFile("lease-recovery");
    let clock = at(0);
    const first = open(file, () => clock);
    first.store.registerIntegration("github-repo-1");
    const crashed = first.store.claimDue({ owner: "poller-crashed", leaseMs: 1_000 })!;
    const competing = open(file, () => clock);
    expect(competing.store.claimDue({ owner: "poller-competing", leaseMs: 1_000 })).toBeUndefined();
    competing.db.close();
    first.db.close();

    clock = at(1_001);
    const restarted = open(file, () => clock);
    const reclaimed = restarted.store.claimDue({ owner: "poller-restarted", leaseMs: 1_000 })!;
    expect(reclaimed).toMatchObject({ claimGeneration: 2 });
    expect(reclaimed.cursor).toBeUndefined();
    expect(() =>
      restarted.store.recordSuccess({
        integrationId: crashed.integrationId,
        owner: "poller-crashed",
        claimGeneration: crashed.claimGeneration,
        result: { complete: false, nextCursor: cursor },
        completeIntervalMs: 60_000,
      }),
    ).toThrow("is not leased by poller-crashed");
    const current = restarted.store.get("github-repo-1")!;
    expect(current).toMatchObject({
      status: "leased",
      claimGeneration: 2,
    });
    expect(current.cursor).toBeUndefined();
    restarted.db.close();
  });

  test("coalesces concurrent worker calls into one bounded provider reconciliation", async () => {
    const state = open(":memory:", () => at(0));
    state.store.registerIntegration("github-repo-1");
    let calls = 0;
    let resolve!: (value: {
      accepted: number;
      ignoredCurrentState: number;
      complete: false;
      nextCursor: GitHubWorkflowTriggerReconcileCursor;
    }) => void;
    const pending = new Promise<{
      accepted: number;
      ignoredCurrentState: number;
      complete: false;
      nextCursor: GitHubWorkflowTriggerReconcileCursor;
    }>((complete) => {
      resolve = complete;
    });
    const worker = createGitHubTriggerReconciliationWorker({
      store: state.store,
      adapter: {
        reconcile: async (input) => {
          calls += 1;
          expect(input).toEqual({
            integrationId: "github-repo-1",
            maxProviderPages: 2,
          });
          return pending;
        },
      },
      owner: "poller-1",
      maxProviderPages: 2,
      leaseMs: 10_000,
      completeIntervalMs: 60_000,
    });

    const first = worker.processDue();
    const second = worker.processDue();
    expect(first).toBe(second);
    await Promise.resolve();
    expect(calls).toBe(1);
    resolve({ accepted: 1, ignoredCurrentState: 0, complete: false, nextCursor: cursor });
    await expect(first).resolves.toMatchObject({
      lastOutcome: "incomplete",
      cursor,
      claimGeneration: 1,
    });
    expect(calls).toBe(1);
    state.db.close();
  });

  test("renews a healthy in-flight reconciliation lease before it can be reclaimed", async () => {
    let clock = at(0);
    const state = open(":memory:", () => clock);
    state.store.registerIntegration("github-repo-1");
    let resolve!: (value: {
      accepted: number;
      ignoredCurrentState: number;
      complete: true;
    }) => void;
    const pending = new Promise<{
      accepted: number;
      ignoredCurrentState: number;
      complete: true;
    }>((complete) => {
      resolve = complete;
    });
    const worker = createGitHubTriggerReconciliationWorker({
      store: state.store,
      adapter: { reconcile: async () => pending },
      owner: "poller-1",
      maxProviderPages: 2,
      leaseMs: 1_000,
      completeIntervalMs: 60_000,
    });

    const running = worker.processDue();
    clock = at(900);
    await new Promise((complete) => setTimeout(complete, 400));
    clock = at(1_001);
    expect(state.store.claimDue({ owner: "poller-2", leaseMs: 1_000 })).toBeUndefined();
    resolve({ accepted: 1, ignoredCurrentState: 0, complete: true });
    await expect(running).resolves.toMatchObject({ lastOutcome: "complete" });
    state.db.close();
  });

  test("stop waits for active work and prevents a new drain until restarted", async () => {
    const state = open(":memory:", () => at(0));
    state.store.registerIntegration("github-repo-1");
    let calls = 0;
    let resolve!: (value: {
      accepted: number;
      ignoredCurrentState: number;
      complete: true;
    }) => void;
    const pending = new Promise<{
      accepted: number;
      ignoredCurrentState: number;
      complete: true;
    }>((complete) => {
      resolve = complete;
    });
    const worker = createGitHubTriggerReconciliationWorker({
      store: state.store,
      adapter: {
        reconcile: async () => {
          calls += 1;
          return pending;
        },
      },
      owner: "poller-1",
      maxProviderPages: 2,
      leaseMs: 10_000,
      completeIntervalMs: 60_000,
      now: () => at(0),
    });

    worker.start();
    await new Promise((complete) => setTimeout(complete, 10));
    expect(calls).toBe(1);
    let stopped = false;
    const stopping = worker.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    const draining = worker.processDue();
    resolve({ accepted: 1, ignoredCurrentState: 0, complete: true });
    await expect(draining).resolves.toMatchObject({ lastOutcome: "complete" });
    await stopping;
    expect(stopped).toBe(true);
    expect(await worker.processDue()).toBeUndefined();
    expect(calls).toBe(1);
    state.db.close();
  });

  test("backs off unavailable calls, preserves the cursor, and safely replays facts", async () => {
    const file = databaseFile("retry");
    let clock = at(0);
    const first = open(file, () => clock);
    first.store.registerIntegration("github-repo-1");
    const initial = first.store.claimDue({ owner: "seed", leaseMs: 10_000 })!;
    first.store.recordSuccess({
      integrationId: initial.integrationId,
      owner: "seed",
      claimGeneration: initial.claimGeneration,
      result: { complete: false, nextCursor: cursor },
      completeIntervalMs: 60_000,
    });
    first.db.close();

    const restarted = open(file, () => clock);
    let calls = 0;
    let insertedFacts = 0;
    const facts = new Set<string>();
    const worker = createGitHubTriggerReconciliationWorker({
      store: restarted.store,
      adapter: {
        reconcile: async (input) => {
          calls += 1;
          expect(input.cursor).toEqual(cursor);
          if (!facts.has("provider-fact-1")) {
            facts.add("provider-fact-1");
            insertedFacts += 1;
          }
          if (calls === 1) throw new Error("GitHub temporarily unavailable");
          return {
            accepted: 1,
            ignoredCurrentState: 0,
            complete: false as const,
            nextCursor: { ...cursor, lifecyclePage: 3 },
          };
        },
      },
      owner: "poller-restarted",
      maxProviderPages: 2,
      leaseMs: 10_000,
      completeIntervalMs: 60_000,
      baseBackoffMs: 1_000,
      maxBackoffMs: 8_000,
    });

    await expect(worker.processDue()).resolves.toMatchObject({
      lastOutcome: "unavailable",
      consecutiveFailures: 1,
      cursor,
      resultComplete: false,
      nextRunAt: at(1_000),
    });
    expect(await worker.processDue()).toBeUndefined();
    clock = at(1_000);
    await expect(worker.processDue()).resolves.toMatchObject({
      lastOutcome: "incomplete",
      consecutiveFailures: 0,
      cursor: { ...cursor, lifecyclePage: 3 },
    });
    expect({ calls, insertedFacts }).toEqual({ calls: 2, insertedFacts: 1 });
    restarted.db.close();
  });

  test("backs off an incomplete result that makes no cursor progress", async () => {
    const state = open(":memory:", () => at(0));
    state.store.registerIntegration("github-repo-1");
    const seeded = state.store.claimDue({ owner: "seed", leaseMs: 10_000 })!;
    state.store.recordSuccess({
      integrationId: seeded.integrationId,
      owner: "seed",
      claimGeneration: seeded.claimGeneration,
      result: { complete: false, nextCursor: cursor },
      completeIntervalMs: 60_000,
    });
    const worker = createGitHubTriggerReconciliationWorker({
      store: state.store,
      adapter: {
        reconcile: async () => ({
          accepted: 0,
          ignoredCurrentState: 0,
          complete: false as const,
          nextCursor: cursor,
        }),
      },
      owner: "poller-1",
      maxProviderPages: 2,
      leaseMs: 10_000,
      completeIntervalMs: 60_000,
      baseBackoffMs: 1_000,
      maxBackoffMs: 8_000,
    });
    await expect(worker.processDue()).resolves.toMatchObject({
      lastOutcome: "unavailable",
      cursor,
      nextRunAt: at(1_000),
      lastError: "Incomplete GitHub reconciliation did not advance its cursor.",
    });
    state.db.close();
  });
});
