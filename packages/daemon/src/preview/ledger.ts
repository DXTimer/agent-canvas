/**
 * Reader for penv's machine-local ledger.
 *
 * penv writes one JSON file per environment to `~/.penv/<id>.json` (atomically:
 * `<id>.json.tmp.<pid>` then rename). This module only ever reads it — the
 * daemon never writes penv's ledger, and never infers an environment's
 * existence from anything else. `penv destroy` deletes the record, so a stray
 * `.env.preview` without a record is not an environment.
 *
 * Deliberately not watched. The ledger changes only when `penv up`/`get`/
 * `destroy` runs, which is rare; the thing that changes often — service
 * liveness — is not in here. A short TTL over a directory of small files is
 * cheaper than a watcher and cannot go stale in a way that matters.
 */

import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** penv's on-disk record. Mirrors `penv/lib/ledger.ts` `PenvRecord`. */
export type PenvRecord = {
  id: string;
  workspace: string | null;
  /** Git toplevel of the worktree. The join key for contexts. */
  repo_root: string;
  /**
   * The shared git dir as of provisioning (`<main-checkout>/.git`). Present
   * from penv 1.1 onward; it is what lets an orphan be torn down after its
   * worktree is gone, because the main checkout still has the committed
   * `.preview/teardown.sh`. Absent on older records, which can then only have
   * their slots released.
   */
  common_dir?: string | null;
  branch: string | null;
  ports: Record<string, number>;
  indexes: Record<string, number>;
  names: Record<string, string>;
  resources: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

const LEDGER_TTL_MS = 3_000;

let cache: { at: number; records: PenvRecord[] } | undefined;

export function penvLedgerDir(): string {
  return process.env.PENV_HOME || join(homedir(), ".penv");
}

/** Discard the cached read. For tests and for the moment after a destroy. */
export function invalidatePenvLedgerCache() {
  cache = undefined;
}

function isPenvRecord(value: unknown): value is PenvRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<PenvRecord>;
  return typeof record.id === "string" && typeof record.repo_root === "string";
}

/**
 * Every live environment on this machine.
 *
 * A corrupt or half-written file is skipped rather than failing the read: penv
 * writes via rename so a torn file should not be observable, but one bad record
 * must never blank the whole list.
 */
export async function listPenvRecords(): Promise<PenvRecord[]> {
  if (cache && Date.now() - cache.at < LEDGER_TTL_MS) return cache.records;

  const dir = penvLedgerDir();
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    // No ledger directory means no environments have ever been provisioned.
    cache = { at: Date.now(), records: [] };
    return [];
  }

  const records: PenvRecord[] = [];
  await Promise.all(
    // `.tmp.<pid>` files are mid-rename writes, not records.
    entries
      .filter((name) => name.endsWith(".json"))
      .map(async (name) => {
        try {
          const parsed: unknown = JSON.parse(await readFile(join(dir, name), "utf8"));
          if (isPenvRecord(parsed)) records.push(parsed);
        } catch {
          // Skip unreadable/corrupt records.
        }
      }),
  );

  records.sort((a, b) => a.id.localeCompare(b.id));
  cache = { at: Date.now(), records };
  return records;
}

/** Look an environment up by worktree root. Callers must pass a realpath. */
export async function findPenvRecordByRoot(root: string): Promise<PenvRecord | undefined> {
  return (await listPenvRecords()).find((record) => record.repo_root === root);
}
