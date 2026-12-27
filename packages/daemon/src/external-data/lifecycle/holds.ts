import { createHash } from "node:crypto";
import {
  CONTENT_HOLD_DURABILITIES,
  CONTENT_HOLD_HOLDER_KINDS,
  type ContentHoldDurability,
  type ContentHoldHolderKind,
  type ContentHoldRecord,
} from "@agent-canvas/shared";
import type { ExternalDataAuditRecorder, ExternalDataAuditRow } from "../audit";
import type { DbClient } from "../../db/worker/db-client";
import { assertSha256 } from "../content-store";
import type { ExternalDataDatabase } from "../database";
import { contentHoldFromRow } from "../records";
import {
  assertContentBlobKnown,
  deleteContentHoldRow,
  insertContentHoldRow,
  type ContentHoldRow,
} from "./holds-store";

export type AcquireContentHoldInput = {
  blobSha256: string;
  holderKind: ContentHoldHolderKind;
  holderId: string;
  reason: string;
  durability: ContentHoldDurability;
  expiresAt?: string;
};

export function createContentHolds({
  db,
  client,
  now,
  recordAudit,
  buildAuditRow,
}: {
  db: ExternalDataDatabase;
  /** Hold lifecycle writes go here; the reads below stay on `db`. */
  client: DbClient;
  now: () => string;
  recordAudit?: ExternalDataAuditRecorder;
  /**
   * Builds the audit row that travels INSIDE the hold operation's transaction,
   * so a hold and the record of taking it cannot come apart. Falls back to
   * `recordAudit` writing separately when absent, which is what the expiry
   * sweep and the tests do.
   */
  buildAuditRow?: (input: Parameters<ExternalDataAuditRecorder>[0]) => ExternalDataAuditRow;
}) {
  const acquire = async (input: AcquireContentHoldInput): Promise<ContentHoldRecord> => {
    const { row, auditInput } = planAcquire(db, now, input);
    await client.call("acquire_content_hold", { ...row, audit: buildAuditRow?.(auditInput) });
    const hold = get(row.id)!;
    // Only when the row could not travel inside the operation. With a builder
    // the audit is already written, in the same transaction as the hold.
    if (!buildAuditRow) recordAudit?.(auditInput);
    return hold;
  };

  const release = async (id: string) => {
    const hold = get(id);
    if (!hold) return { id, released: true as const };
    const auditInput = planRelease(db, hold);
    await client.call("release_content_hold", {
      id,
      audit: buildAuditRow?.(auditInput),
    });
    if (!buildAuditRow) recordAudit?.(auditInput);
    return { id, released: true as const };
  };

  const releaseExpired = async () => {
    const timestamp = now();
    const rows = db
      .prepare(
        `
          SELECT id FROM content_holds
          WHERE durability = 'lease' AND expires_at IS NOT NULL AND expires_at <= ?
        `,
      )
      .all(timestamp) as Array<{ id: unknown }>;
    // Sequential rather than concurrent: these are worker operations now, and
    // issuing the whole expired set at once would put an unbounded burst on the
    // write lane (standing rule 3) for a sweep nothing is waiting on.
    for (const row of rows) await release(String(row.id));
    return rows.length;
  };

  const get = (id: string) => readHold(db, id);

  const list = (options: ListContentHoldsOptions = {}) => readHolds(db, now, options);

  const withLease = async <T>(
    input: Omit<AcquireContentHoldInput, "durability">,
    work: () => Promise<T>,
  ) => {
    const hold = await acquire({ ...input, durability: "lease" });
    try {
      return await work();
    } finally {
      // Awaited in `finally`: the lease must be gone before the caller
      // continues, or a retry can collide with its own stale hold.
      await release(hold.id);
    }
  };

  return { acquire, release, releaseExpired, get, list, withLease };
}

/**
 * The same holds, written synchronously on the connection the caller is
 * already using.
 *
 * This exists for backup, and only for backup. Restore takes its portable
 * holds inside the metadata import's own main-connection transaction, so that
 * the restored metadata and the holds pinning its blobs commit together or not
 * at all; handing those writes to the worker would put them in a separate
 * transaction that could only block on the import's write lock until the busy
 * timeout gave up. Export's leases are here for the same reason in reverse —
 * they are a handful of statements in a rare, single-shot operation, and there
 * is nothing for the worker to relieve.
 *
 * The one thing given up relative to {@link createContentHolds} is that a hold
 * and its audit row are written in sequence rather than inside one transaction.
 * During restore that costs nothing, since the caller's transaction already
 * covers both. During export it leaves the pre-worker behaviour exactly as it
 * was, which is the behaviour these paths have shipped with throughout.
 */
export function createMainConnectionContentHolds({
  db,
  now,
  recordAudit,
}: {
  db: ExternalDataDatabase;
  now: () => string;
  recordAudit?: ExternalDataAuditRecorder;
}) {
  const acquire = (input: AcquireContentHoldInput): ContentHoldRecord => {
    const { row, auditInput } = planAcquire(db, now, input);
    insertContentHoldRow(db, row);
    recordAudit?.(auditInput);
    return readHold(db, row.id)!;
  };

  const release = (id: string) => {
    const hold = readHold(db, id);
    if (!hold) return { id, released: true as const };
    const auditInput = planRelease(db, hold);
    deleteContentHoldRow(db, id);
    recordAudit?.(auditInput);
    return { id, released: true as const };
  };

  return {
    acquire,
    release,
    get: (id: string) => readHold(db, id),
    list: (options: ListContentHoldsOptions = {}) => readHolds(db, now, options),
  };
}

export type ListContentHoldsOptions = { blobSha256?: string; activeOnly?: boolean };

/**
 * Everything about acquiring a hold except the write: validation, the derived
 * id, and the description of what to audit. Shared so the two surfaces cannot
 * disagree about what a hold is, only about which connection records it.
 */
function planAcquire(
  db: ExternalDataDatabase,
  now: () => string,
  input: AcquireContentHoldInput,
): { row: ContentHoldRow; auditInput: Parameters<ExternalDataAuditRecorder>[0] } {
  assertSha256(input.blobSha256);
  if (!CONTENT_HOLD_HOLDER_KINDS.includes(input.holderKind)) {
    throw new Error("Invalid content hold holder kind.");
  }
  if (!CONTENT_HOLD_DURABILITIES.includes(input.durability)) {
    throw new Error("Invalid content hold durability.");
  }
  const holderId = bounded(input.holderId, "content hold holder id", 300);
  const reason = bounded(input.reason, "content hold reason", 500);
  const createdAt = now();
  const expiresAt = validateExpiry(input.durability, input.expiresAt, createdAt);
  // Checked here as well as inside the operation: the async surface would
  // otherwise pay a worker round trip to learn what this read answers, and the
  // synchronous surface has no operation to check it for it.
  assertContentBlobKnown(db, input.blobSha256);
  const id = createHash("sha256")
    .update(["content-hold", input.blobSha256, input.holderKind, holderId, reason].join("\0"))
    .digest("hex");
  return {
    row: {
      id,
      blobSha256: input.blobSha256,
      holderKind: input.holderKind,
      holderId,
      reason,
      durability: input.durability,
      expiresAt: expiresAt ?? null,
      createdAt,
    },
    auditInput: {
      action: "content.hold.acquire" as const,
      actorKind: (input.holderKind === "user" ? "user" : "system") as "user" | "system",
      bytes: blobSize(db, input.blobSha256),
      outcome: "succeeded" as const,
      detail: {
        holdId: id,
        blobSha256: input.blobSha256,
        holderKind: input.holderKind,
        holderId,
        durability: input.durability,
        expiresAt: expiresAt ?? null,
      },
    },
  };
}

function planRelease(
  db: ExternalDataDatabase,
  hold: ContentHoldRecord,
): Parameters<ExternalDataAuditRecorder>[0] {
  return {
    action: "content.hold.release" as const,
    actorKind: (hold.holderKind === "user" ? "user" : "system") as "user" | "system",
    bytes: blobSize(db, hold.blobSha256),
    outcome: "succeeded" as const,
    detail: {
      holdId: hold.id,
      blobSha256: hold.blobSha256,
      holderKind: hold.holderKind,
      holderId: hold.holderId,
    },
  };
}

function readHold(db: ExternalDataDatabase, id: string): ContentHoldRecord | undefined {
  const row = db.prepare("SELECT * FROM content_holds WHERE id = ?").get(id);
  return row ? contentHoldFromRow(row as Record<string, unknown>) : undefined;
}

function readHolds(
  db: ExternalDataDatabase,
  now: () => string,
  { blobSha256, activeOnly = true }: ListContentHoldsOptions,
) {
  if (blobSha256) assertSha256(blobSha256);
  const clauses: string[] = [];
  const parameters: unknown[] = [];
  if (blobSha256) {
    clauses.push("blob_sha256 = ?");
    parameters.push(blobSha256);
  }
  if (activeOnly) {
    clauses.push("(durability = 'durable' OR expires_at IS NULL OR expires_at > ?)");
    parameters.push(now());
  }
  return (
    db
      .prepare(
        `SELECT * FROM content_holds${
          clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""
        } ORDER BY created_at, id`,
      )
      .all(...parameters) as Record<string, unknown>[]
  ).map(contentHoldFromRow);
}

function validateExpiry(
  durability: ContentHoldDurability,
  expiresAt: string | undefined,
  now: string,
) {
  if (durability === "durable") {
    if (expiresAt !== undefined) throw new Error("Durable content holds cannot expire implicitly.");
    return undefined;
  }
  if (
    !expiresAt ||
    !Number.isFinite(Date.parse(expiresAt)) ||
    Date.parse(expiresAt) <= Date.parse(now)
  ) {
    throw new Error("Lease content holds require a future expiry.");
  }
  return new Date(expiresAt).toISOString();
}

function bounded(value: string, label: string, maximum: number) {
  const normalized = String(value ?? "").trim();
  if (!normalized || normalized.length > maximum || /[\0\r\n]/.test(normalized)) {
    throw new Error(`Invalid ${label}.`);
  }
  return normalized;
}

function blobSize(db: ExternalDataDatabase, sha256: string) {
  const row = db.prepare("SELECT size_bytes FROM content_blobs WHERE sha256 = ?").get(sha256) as
    | { size_bytes?: unknown }
    | undefined;
  return Number(row?.size_bytes ?? 0);
}
