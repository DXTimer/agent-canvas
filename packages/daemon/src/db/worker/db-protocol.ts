/**
 * The wire format between the daemon and the thread that owns the database.
 *
 * Deliberately a NAMED-OPERATION protocol rather than SQL-over-RPC. Sending
 * `run(sql, params)` across the boundary would recreate all 861 of today's
 * call sites one hop away, could never be authorized (a SQL string has no
 * subject), and would leave nothing to attribute a cost or a permission to.
 * A named operation with a typed payload can be measured, authorized, and one
 * day dispatched somewhere other than a worker.
 *
 * Two rules the protocol enforces by having no way to express the alternative:
 *
 *  - No interactive transactions. There is no `begin` / `commit` message and no
 *    transaction handle. Every transaction lives wholly inside one operation,
 *    which is how it stays atomic once callers are asynchronous — and is the
 *    same rule that stops a write lock ever being held across a network hop.
 *  - No cursors or statement handles. An operation takes a payload and returns
 *    a value; nothing stateful survives between messages.
 */

/**
 * Who the operation is on behalf of.
 *
 * Unused today: the daemon has exactly one principal, and requests are
 * authenticated per DEVICE (`x-agent-canvas-host-id`), with anything arriving
 * on loopback trusted unconditionally. It is reserved here because the envelope
 * is the one thing that is genuinely expensive to retrofit — re-plumbing an
 * untyped boundary later is far more work than carrying an optional field now.
 * When a person becomes the principal, this is where they arrive.
 */
export type DbActor = {
  hostId: string;
  personId?: string;
};

export type DbRequest = {
  id: number;
  op: string;
  payload: unknown;
  actor?: DbActor;
};

/**
 * Errors are rebuilt rather than passed: an Error does not survive structured
 * clone with its prototype intact, and callers legitimately branch on `name`
 * (a SQLite constraint failure and a programming mistake are not the same
 * thing). Anything beyond name/message/code would be guesswork.
 */
export type SerializedError = {
  name: string;
  message: string;
  code?: string;
};

export type DbResponse =
  | { id: number; ok: true; result: unknown; execMs: number }
  | { id: number; ok: false; error: SerializedError; execMs: number };

/** Sent once, first, so the worker knows which file to open. */
export type DbWorkerInit = {
  kind: "init";
  databasePath: string;
  slowStatementThresholdMs: number;
  /** The worker asserts this is applied; it never migrates. */
  expectedMigrationId: string;
  readonly?: boolean;
};

/** Sent once the connection is open and the registry is live. */
export type DbWorkerReady = { kind: "ready" } | { kind: "failed"; error: SerializedError };

export function serializeError(error: unknown): SerializedError {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return {
      name: error.name,
      message: error.message,
      ...(typeof code === "string" ? { code } : {}),
    };
  }
  return { name: "Error", message: String(error) };
}

export function deserializeError(serialized: SerializedError): Error {
  const error = new Error(serialized.message);
  error.name = serialized.name;
  if (serialized.code) (error as { code?: string }).code = serialized.code;
  return error;
}
