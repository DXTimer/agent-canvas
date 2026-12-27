/**
 * Daemon-facing preview-environment actions.
 *
 * Read paths here are PURE: they probe, but they never emit a delta and never
 * persist. Only `createPreviewTick` emits. A read API that writes as a side
 * effect is a shape this codebase has been bitten by more than once, so the
 * separation is structural rather than a convention.
 */

import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import type {
  DestroyPreviewEnvironmentResponse,
  FilesystemContextRecord,
  PreviewEnvironment,
  PreviewEnvironmentListResponse,
  PreviewEnvironmentResponse,
  SseDelta,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { commandExists, commandPath } from "../system/commands";
import {
  buildPreviewEnvironment,
  canonicalRoot,
  hasPreviewScripts,
  notProvisionedEnvironment,
} from "./environment";
import { invalidatePenvLedgerCache, listPenvRecords, type PenvRecord } from "./ledger";

/** Ceiling on ports probed across all environments in one tick. */
const MAX_PORTS_PER_TICK = 96;
/**
 * How many environments the fleet listing probes.
 *
 * Bounded for socket and subprocess use, not for latency: every probe in the
 * listing is fired in parallel (Promise.all over records, and again over each
 * record's ports), so a blackholed port costs one probe timeout in total rather
 * than one per port. The tick's tighter budget is the right one for a job that
 * repeats every 15s; a mount-time request that omitted service state would
 * render an environment as "0/0 up", which reads as "has no services" rather
 * than "not checked" — worse than the cost it saves.
 *
 * The cap exists so a pathological ledger cannot open unbounded sockets at
 * once. Beyond it an environment is still listed with its allocations, status
 * and leaks.
 */
const MAX_ENVIRONMENTS_PER_LISTING = 200;
const PREVIEW_TICK_INTERVAL_MS = 15_000;
const PENV_DESTROY_TIMEOUT_MS = 120_000;

export type PreviewActionsOptions = {
  localHostId: string;
  now: () => string;
  listContexts: () => FilesystemContextRecord[];
};

export function penvAvailable(): boolean {
  return commandExists("penv");
}

/**
 * Index contexts by canonical worktree root so ledger records can be attributed
 * to the sessions that own them.
 */
async function contextsByRoot(
  contexts: FilesystemContextRecord[],
): Promise<Map<string, FilesystemContextRecord>> {
  const byRoot = new Map<string, FilesystemContextRecord>();
  await Promise.all(
    contexts
      .filter((context) => context.type === "repo_worktree")
      .map(async (context) => {
        byRoot.set(await canonicalRoot(context.repo?.root ?? context.path), context);
      }),
  );
  return byRoot;
}

export function createPreviewActions({ localHostId, now, listContexts }: PreviewActionsOptions) {
  /**
   * One context's environment. Absent when the context is not a worktree, or
   * its repo defines no preview lifecycle at all.
   */
  async function getContextPreview(contextId: string): Promise<PreviewEnvironmentResponse> {
    // `listContexts` is the LOCAL store; a session on a paired remote host has
    // no entry here. The env tab is offered for every session, so throwing
    // would paint a red error banner on every remote session. Absence is the
    // honest answer, and matches how the sibling Diff surface degrades.
    const context = listContexts().find((candidate) => candidate.id === contextId);
    if (!context) return {};
    // Only a linked worktree can own an environment; a main checkout has none.
    // That is an absence, not a status.
    if (context.type !== "repo_worktree") return {};

    const root = await canonicalRoot(context.repo?.root ?? context.path);
    const record = (await listPenvRecords()).find((candidate) => candidate.repo_root === root);
    if (record) {
      return {
        environment: await buildPreviewEnvironment({
          record,
          hostId: localHostId,
          contextId,
          now,
        }),
      };
    }
    if (!(await hasPreviewScripts(root))) return {};
    return {
      environment: notProvisionedEnvironment({
        repoRoot: root,
        branch: context.repo?.branch ?? null,
        hostId: localHostId,
        contextId,
        now,
      }),
    };
  }

  /** Every environment on this host, orphans included. */
  async function listPreviews(): Promise<PreviewEnvironmentListResponse> {
    if (!penvAvailable()) return { environments: [], available: false };
    const records = await listPenvRecords();
    const byRoot = await contextsByRoot(listContexts());
    const environments = await Promise.all(
      records.map((record, index) =>
        buildPreviewEnvironment({
          record,
          hostId: localHostId,
          contextId: byRoot.get(record.repo_root)?.id,
          now,
          probeServices: index < MAX_ENVIRONMENTS_PER_LISTING,
        }),
      ),
    );
    // Leaks first — they are the reason to open this list.
    environments.sort(
      (a, b) =>
        Number(b.leaks.length > 0) - Number(a.leaks.length > 0) || a.penvId.localeCompare(b.penvId),
    );
    return { environments, available: true };
  }

  /**
   * Tear one environment down through penv.
   *
   * Two paths. While the worktree exists, run from inside it: that is how
   * `penv destroy` resolves the id and finds the repo's `teardown.sh`. Once it
   * is gone, `penv destroy --id` takes over and runs the main checkout's
   * committed copy instead, found through the `common_dir` in the record.
   *
   * A record with no `common_dir` (written before penv 1.1) can only have its
   * slots released, which would leave the databases behind while removing the
   * only record naming them. That is refused rather than reported as a clean
   * destroy.
   */
  async function destroyPreview(penvId: string): Promise<DestroyPreviewEnvironmentResponse> {
    if (!penvAvailable()) throw httpError(409, "penv is not installed on this host.");
    const record = (await listPenvRecords()).find((candidate) => candidate.id === penvId);
    if (!record) throw httpError(404, `Unknown preview environment: ${penvId}`);

    const worktreePresent = await pathIsPresent(record.repo_root);
    if (!worktreePresent && !record.common_dir) {
      throw httpError(
        409,
        `${penvId} cannot be destroyed automatically: its worktree is gone and the record predates ` +
          `penv's common_dir, so no teardown script can be found. Drop its resources by hand, then ` +
          `remove ${penvId}.json from the penv ledger.`,
      );
    }
    const result = await runPenvDestroy(record, worktreePresent);
    invalidatePenvLedgerCache();
    if (!result.ok) {
      throw httpError(
        502,
        `penv destroy failed for ${penvId}; slots were NOT released. ${result.detail}`.trim(),
      );
    }
    return { penvId, destroyed: true, detail: result.detail || undefined };
  }

  return { getContextPreview, listPreviews, destroyPreview };
}

async function pathIsPresent(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function runPenvDestroy(
  record: PenvRecord,
  worktreePresent: boolean,
): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    const binary = commandPath("penv");
    if (!binary) {
      resolve({ ok: false, detail: "penv not found on PATH." });
      return;
    }
    // `--id` addresses the env directly; cwd then only has to be a directory
    // that exists, since penv finds the teardown script through common_dir.
    const args = worktreePresent ? ["destroy", "--json"] : ["destroy", "--id", record.id, "--json"];
    execFile(
      binary,
      args,
      {
        cwd: worktreePresent ? record.repo_root : homedir(),
        timeout: PENV_DESTROY_TIMEOUT_MS,
        killSignal: "SIGKILL",
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        resolve({ ok: !error, detail: (stderr || stdout || "").trim() });
      },
    );
  });
}

export type PreviewTickOptions = PreviewActionsOptions & {
  emitDelta: (delta: SseDelta) => void;
  /**
   * Worktree roots worth probing — normally the contexts of running sessions.
   * Async because resolving a context path to its canonical root touches the
   * filesystem, and the tick must not work from a stale snapshot.
   */
  activeRoots: () => Promise<Set<string>>;
};

/**
 * The single shared probe timer.
 *
 * One interval for the whole host, not one per context: a per-entity timer with
 * an unbounded entity count is a shape that has bitten this codebase before.
 * The port budget is global for the same reason.
 *
 * Emits `preview` only when derived state actually flips, so an idle fleet
 * produces no traffic.
 */
export function createPreviewTick({
  localHostId,
  now,
  listContexts,
  emitDelta,
  activeRoots,
}: PreviewTickOptions) {
  const lastSignature = new Map<string, string>();
  let timer: NodeJS.Timeout | undefined;
  let running = false;

  function signatureOf(environment: PreviewEnvironment): string {
    return [
      environment.status,
      environment.up,
      environment.total,
      environment.leaks.map((leak) => leak.kind).join(","),
      environment.services.map((service) => `${service.name}:${service.status}`).join(","),
    ].join("|");
  }

  async function sweep() {
    if (running || !penvAvailable()) return;
    running = true;
    try {
      const roots = await activeRoots();
      if (roots.size === 0) return;
      const byRoot = await contextsByRoot(listContexts());
      let budget = MAX_PORTS_PER_TICK;

      for (const record of await listPenvRecords()) {
        if (!roots.has(record.repo_root)) continue;
        const cost = Math.max(1, Object.keys(record.ports).length);
        if (budget - cost < 0) break;
        budget -= cost;

        const environment = await buildPreviewEnvironment({
          record,
          hostId: localHostId,
          contextId: byRoot.get(record.repo_root)?.id,
          now,
        });
        const signature = signatureOf(environment);
        if (lastSignature.get(record.id) === signature) continue;
        lastSignature.set(record.id, signature);
        emitDelta({ kind: "preview", environment });
      }
    } catch {
      // A probe failure must never take the daemon's timer down; the next tick
      // re-reads everything from scratch.
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => void sweep(), PREVIEW_TICK_INTERVAL_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      lastSignature.clear();
    },
    sweep,
  };
}
