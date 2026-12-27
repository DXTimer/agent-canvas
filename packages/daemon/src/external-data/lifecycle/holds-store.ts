/**
 * The content-hold statements, written once and connection-agnostic.
 *
 * Two callers need exactly these writes on different connections, and neither
 * is wrong to. The runtime takes and drops holds constantly — every
 * materialization, every distribution, every derivation — so those go through
 * the database worker. Backup restore takes its holds INSIDE the metadata
 * import's own transaction on the main connection, where the whole point is
 * that the restored metadata and the holds protecting its blobs become visible
 * in one commit; routing them to the worker would put them in a different
 * transaction on a different connection, which does not just weaken that
 * guarantee but deadlocks against the import's open write lock.
 *
 * So the statement lives here and the call site picks the connection. That is
 * the same split `insertExternalDataAuditRow` uses, and it is what keeps the
 * two surfaces in `holds.ts` from drifting into two different schemas.
 */

export type ContentHoldRow = {
  id: string;
  blobSha256: string;
  holderKind: string;
  holderId: string;
  reason: string;
  durability: string;
  expiresAt: string | null;
  createdAt: string;
};

type WritableDb = { prepare(sql: string): { run(...params: unknown[]): unknown } };
type ReadableDb = { prepare(sql: string): { get(...params: unknown[]): unknown } };

/**
 * A hold on bytes that are not in the inventory would pin nothing and, worse,
 * would read later as protection that exists. Checked at the statement rather
 * than at one caller so both surfaces inherit it.
 */
export function assertContentBlobKnown(db: ReadableDb, sha256: string) {
  if (!db.prepare("SELECT 1 FROM content_blobs WHERE sha256 = ?").get(sha256)) {
    throw new Error("Cannot hold an unknown content blob.");
  }
}

/**
 * Upsert rather than insert: the id is derived from the identity columns, so a
 * re-acquire is a renewal of the same hold and must not be a constraint error.
 */
export function insertContentHoldRow(db: WritableDb, row: ContentHoldRow) {
  db.prepare(
    `
    INSERT INTO content_holds (
      id, blob_sha256, holder_kind, holder_id, reason,
      durability, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(blob_sha256, holder_kind, holder_id, reason) DO UPDATE SET
      durability = excluded.durability,
      expires_at = excluded.expires_at
  `,
  ).run(
    row.id,
    row.blobSha256,
    row.holderKind,
    row.holderId,
    row.reason,
    row.durability,
    row.expiresAt,
    row.createdAt,
  );
}

export function deleteContentHoldRow(db: WritableDb, id: string) {
  db.prepare("DELETE FROM content_holds WHERE id = ?").run(id);
}
