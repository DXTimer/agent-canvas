/**
 * Assembles one `PreviewEnvironment` from the three derived inputs: the penv
 * ledger record, the worktree's `.env.preview`, and a liveness probe.
 *
 * Nothing here is persisted. The record is rebuilt on every read, which is what
 * keeps it from drifting out of sync with resources the daemon does not own.
 */

import { execFile } from "node:child_process";
import { access, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  orderPreviewResources,
  previewResourceLabel,
  summarizePreviewServices,
  type PreviewEnvironment,
  type PreviewLeak,
  type PreviewResource,
} from "@agent-canvas/shared";
import type { PenvRecord } from "./ledger";
import { readPreviewEnvFile, previewEnvFilePath } from "./env-file";
import { resolvePreviewServices } from "./services";

/** Does this repo define preview lifecycle scripts at all? */
export async function hasPreviewScripts(repoRoot: string): Promise<boolean> {
  try {
    await access(join(repoRoot, ".preview", "provision.sh"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Is the recorded root still a live worktree?
 *
 * Both halves matter: the directory can be gone entirely, or it can survive as
 * a plain directory after the worktree was removed. Either way its resources
 * are still allocated and nothing will ever release them.
 */
export async function worktreeIsLive(repoRoot: string): Promise<boolean> {
  try {
    await access(repoRoot);
  } catch {
    return false;
  }
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", repoRoot, "rev-parse", "--is-inside-work-tree"],
      { timeout: 2_000, killSignal: "SIGKILL", encoding: "utf8" },
      (error, stdout) => resolve(!error && stdout.trim() === "true"),
    );
  });
}

/**
 * Resolve a context path to the form the ledger stores.
 *
 * penv records the git toplevel, which is already a realpath. A context path
 * may be the symlinked form — on macOS `/tmp` vs `/private/tmp` — so comparing
 * raw strings silently misses. Never join on branch: a worktree can be renamed
 * or switched, and the env deliberately survives that.
 */
export async function canonicalRoot(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

export async function buildPreviewEnvironment({
  record,
  hostId,
  contextId,
  now,
  probeServices = true,
}: {
  record: PenvRecord;
  hostId: string;
  contextId?: string;
  now: () => string;
  /**
   * Set false to skip the liveness probe under a caller's global budget. The
   * environment still reports its allocations, status and leaks; only service
   * state is omitted.
   */
  probeServices?: boolean;
}): Promise<PreviewEnvironment> {
  const live = await worktreeIsLive(record.repo_root);
  const envFile = await readPreviewEnvFile(record.repo_root);

  const leaks: PreviewLeak[] = [];
  if (!live) {
    // `penv destroy --id` can still tear this down when the record carries the
    // main checkout's git dir: the worktree's teardown script went with it, but
    // the main checkout has the same committed copy. Without it penv can only
    // release the slots, so offering a Destroy button would be a lie.
    const destroyable = Boolean(record.common_dir);
    leaks.push({
      kind: "orphaned_worktree",
      detail: destroyable
        ? `Worktree is gone; its resources are still allocated: ${describeAllocations(record)}.`
        : `Worktree is gone and this record predates penv's common_dir, so its teardown script cannot be found. These are still allocated and must be dropped by hand: ${describeAllocations(record)}.`,
      destroyable,
    });
  }

  // A dead env's ports tell us nothing, and probing a gone worktree's supervisor
  // is pointless — skip straight to the leak report.
  const { services, source, supervisor } =
    live && probeServices
      ? await resolvePreviewServices({
          repoRoot: record.repo_root,
          values: envFile.values,
          ports: record.ports,
          now,
        })
      : {
          services: [],
          source: "none" as const,
          supervisor: { stale: false, statuses: new Map(), reachable: false },
        };

  if (supervisor.stale && supervisor.socketPath) {
    leaks.push({
      kind: "stale_supervisor_socket",
      detail:
        "Supervisor socket exists but nothing is listening; the process manager died without cleaning up.",
      socketPath: supervisor.socketPath,
    });
  }

  const { up, total } = summarizePreviewServices(services);
  return {
    penvId: record.id,
    contextId,
    hostId,
    repoRoot: record.repo_root,
    branch: record.branch,
    status: live ? "provisioned" : "orphaned",
    resources: orderPreviewResources(ledgerResources(record), envFile.resources),
    services,
    serviceSource: source,
    up,
    total,
    leaks,
    envFilePath: envFile.path,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  };
}

/**
 * An environment for a worktree that has lifecycle scripts but no ledger
 * record — provisioning has not run, or it was destroyed. Reported so the UI
 * can say "not provisioned" rather than showing nothing at all.
 */
export function notProvisionedEnvironment({
  repoRoot,
  branch,
  hostId,
  contextId,
  now,
}: {
  repoRoot: string;
  branch: string | null;
  hostId: string;
  contextId?: string;
  now: () => string;
}): PreviewEnvironment {
  const timestamp = now();
  return {
    penvId: "",
    contextId,
    hostId,
    repoRoot,
    branch,
    status: "not_provisioned",
    resources: [],
    services: [],
    serviceSource: "none",
    up: 0,
    total: 0,
    leaks: [],
    envFilePath: previewEnvFilePath(repoRoot),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

/** Human-readable summary of what an orphan is still holding. */
function describeAllocations(record: PenvRecord): string {
  const parts: string[] = [];
  const names = Object.values(record.names);
  if (names.length > 0) parts.push(names.join(", "));
  for (const [name, index] of Object.entries(record.indexes)) parts.push(`${name} index ${index}`);
  const ports = Object.values(record.ports);
  if (ports.length > 0) parts.push(`ports ${ports.join(", ")}`);
  return parts.length > 0 ? parts.join("; ") : "no recorded allocations";
}

/**
 * The allocations penv itself recorded, as resources.
 *
 * These are resources by the spec's own definition — "an allocation the env
 * owns" — and for some repos they are the ONLY place a given resource appears.
 * DNSimple never writes a `REDIS_URL`; its indices exist as
 * `APPLICATION_REDIS_DB=6`, which is an anonymous integer in the env file and
 * an authoritative `indexes: {redis-app: 6}` in the ledger. Reading them from
 * the ledger beats inferring redis-ness from key names.
 *
 * Ports are deliberately NOT emitted: they are already the service rows, whose
 * name is the allocation name and whose URL is built from the port. Emitting
 * them here would show the same service twice — three times for a repo that
 * also writes `PORT=` into its env file.
 */
function ledgerResources(record: PenvRecord): PreviewResource[] {
  const resources: PreviewResource[] = [];
  for (const [name, index] of Object.entries(record.indexes)) {
    const value = String(index);
    // penv has exactly one index pool and it is the redis one
    // (`penv get index redis 2-63`). Add a kind here if it ever grows another.
    resources.push({ kind: "redis", key: name, label: value, value });
  }
  for (const [name, value] of Object.entries(record.names)) {
    resources.push({ kind: "value", key: name, label: previewResourceLabel(name, value), value });
  }
  return resources;
}
