/**
 * The main thread's handle on the database.
 *
 * Two implementations behind one type. `createWorkerDbClient` talks to the
 * worker; `createLoopbackDbClient` runs the same registry synchronously against
 * a connection the caller owns. The loopback is not a mock — it dispatches the
 * identical handlers — which is what keeps the thousands of existing tests
 * cheap as call sites migrate: a test gets real behaviour without spawning a
 * thread, while production gets the same behaviour off the main thread.
 *
 * Timing is split deliberately. `execMs` is how long the statement took;
 * `queueWaitMs` is everything else in the round trip. Queue wait climbing while
 * execution stays flat is the signal that a second lane might be justified —
 * but ONLY alongside `inFlight`, and this is why.
 *
 * `queueWaitMs` is measured as round trip minus execution, so it contains
 * transport, structured clone, AND time the worker thread spent waiting for a
 * CPU. On a loaded machine a thread can wait hundreds of milliseconds with an
 * empty queue, which looks identical to saturation and is the opposite problem:
 * adding a second worker to a starved one makes it worse. `inFlight` — how many
 * operations were outstanding when this one was dispatched — separates them.
 * High wait with `inFlight` near zero is a starved thread and belongs to the
 * machine; high wait with `inFlight` climbing is genuine saturation and belongs
 * to us. Do not conclude either without both numbers.
 */

import type { Database } from "bun:sqlite";
import { runDbOp } from "./db-ops";
import type { DbOpName, DbOpPayload, DbOpResult } from "./db-ops";
import {
  deserializeError,
  serializeError,
  type DbActor,
  type DbResponse,
  type DbWorkerReady,
} from "./db-protocol";

export type DbOpTiming = {
  op: string;
  /** Time between the call and the worker starting it. */
  queueWaitMs: number;
  /**
   * How many operations were already outstanding when this one was sent.
   * Without it, queue wait cannot be told apart from a starved worker thread.
   */
  inFlight: number;
  /** Time the operation itself took on the worker. */
  execMs: number;
  failed: boolean;
};

export type DbClient = {
  call<Name extends DbOpName>(
    op: Name,
    payload: DbOpPayload<Name>,
    actor?: DbActor,
  ): Promise<DbOpResult<Name>>;
  close(): Promise<void>;
};

const SLOW_OP_MS = 250;
const COOLDOWN_MS = 10_000;

function defaultOnTiming() {
  let lastWarnedAt = -Infinity;
  return (timing: DbOpTiming) => {
    const total = timing.queueWaitMs + timing.execMs;
    if (total < SLOW_OP_MS) return;
    const now = Date.now();
    if (now - lastWarnedAt < COOLDOWN_MS) return;
    lastWarnedAt = now;
    // The diagnosis depends on the depth, so the message states the one the
    // numbers support rather than the one that sounds likely. Blaming a
    // saturated worker for what is actually a starved thread would send the
    // next person to add a second worker to a machine that has no CPU to give
    // it, which makes the problem worse.
    const diagnosis =
      timing.inFlight > 1
        ? `${timing.inFlight} operations were already in flight: the worker is behind.`
        : `Nothing was queued ahead of it, so the wait is the worker thread not ` +
          `getting scheduled — look at machine load before changing anything here.`;
    console.error(
      `[db-op] ${timing.op} took ${total.toFixed(0)}ms ` +
        `(queued ${timing.queueWaitMs.toFixed(0)}ms, ran ${timing.execMs.toFixed(0)}ms, ` +
        `${timing.inFlight} in flight). ${diagnosis}`,
    );
  };
}

/**
 * What the loopback actually needs: anything that can prepare a statement.
 *
 * Widened from `Database` so a caller holding the narrowed structural type the
 * daemon passes around can use it without a cast at every call site. Operations
 * only ever prepare statements, so this is the honest requirement.
 */
export type LoopbackDatabase = { prepare(sql: string): unknown };

/**
 * Runs operations synchronously on the caller's own connection.
 *
 * For tests, and for the boot window before the worker exists. Same registry,
 * same handlers, same errors — only the thread differs.
 */
export function createLoopbackDbClient(db: LoopbackDatabase): DbClient {
  return {
    async call(op, payload) {
      // Still async: callers must be written against the real contract, or they
      // will silently depend on synchronous completion and break on the worker.
      return runDbOp(db as Database, op as string, payload) as never;
    },
    async close() {},
  };
}

/**
 * Where the worker module actually is, which differs between the two ways this
 * code runs.
 *
 * In dev it is the `.ts` file sitting next to this one. In a `--compile`
 * executable the bundler has flattened `db-client.ts` into the main chunk, so
 * `import.meta.url` is the executable at the bunfs root, and the worker — which
 * has to be passed to the build as its own entrypoint, because the bundler does
 * not trace it from the `new Worker` call — is emitted as JavaScript at the path
 * it had beneath the entrypoints' common root.
 *
 * Both halves are asserted by `db-worker-bundling.test.ts`, which builds a real
 * executable and boots it. Nothing else can catch this: every unit test runs
 * from source, where the dev branch is always the right answer, which is exactly
 * how a release that could not start its own database shipped.
 */
function databaseWorkerEntry(): URL {
  return import.meta.url.endsWith(".ts")
    ? new URL("./db-worker.ts", import.meta.url)
    : new URL("./db/worker/db-worker.js", import.meta.url);
}

export function createWorkerDbClient(options: {
  databasePath: string;
  expectedMigrationId: string;
  readonly?: boolean;
  slowStatementThresholdMs?: number;
  workerUrl?: URL;
  onTiming?: (timing: DbOpTiming) => void;
}): { client: DbClient; ready: Promise<void> } {
  const onTiming = options.onTiming ?? defaultOnTiming();
  // The worker entry is named at runtime, and the extension is the whole point.
  //
  // `bun build --compile` does not trace `new Worker(new URL("./x.ts", ...))`
  // into the executable — verified against Bun 1.3.9, where the module count is
  // identical with and without the call. The worker therefore has to be passed
  // to the build as a second entrypoint, and the bundler compiles it to
  // `db-worker.js` inside the executable while the source on disk is
  // `db-worker.ts`. Asking for the wrong one is not a resolution fallback: it is
  // `ModuleNotFound`, at boot, fatal.
  //
  // This shipped. Dev resolves against the real file and worked perfectly;
  // every compiled release died the moment it reached this line, and one fleet
  // host was left unbootable because the daemon migrates the database before it
  // gets here, so the failed update rolled the binary back underneath a
  // database that had already moved forward.
  const worker = new Worker((options.workerUrl ?? databaseWorkerEntry()).href, { type: "module" });

  let nextId = 1;
  type Pending = {
    op: string;
    sentAt: number;
    /** Operations already outstanding when this one was dispatched. */
    inFlight: number;
    resolve: (v: unknown) => void;
    reject: (e: unknown) => void;
  };
  const pending = new Map<number, Pending>();
  let closed = false;

  const ready = new Promise<void>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent) => {
      const message = event.data as DbResponse | DbWorkerReady;

      if ((message as DbWorkerReady).kind === "ready") return resolve();
      if ((message as DbWorkerReady).kind === "failed") {
        return reject(
          deserializeError((message as { error: ReturnType<typeof serializeError> }).error),
        );
      }

      const response = message as DbResponse;
      const slot = pending.get(response.id);
      if (!slot) return;
      pending.delete(response.id);
      const roundTripMs = performance.now() - slot.sentAt;
      onTiming({
        op: slot.op,
        // What the round trip cost beyond the work itself: transport, plus time
        // behind other operations, plus time the worker waited for a CPU.
        queueWaitMs: Math.max(0, roundTripMs - response.execMs),
        execMs: response.execMs,
        inFlight: slot.inFlight,
        failed: !response.ok,
      });
      if (response.ok) slot.resolve(response.result);
      else slot.reject(deserializeError(response.error));
    };

    // A worker that dies takes every in-flight operation with it. Failing them
    // explicitly turns that into visible errors rather than promises that never
    // settle and requests that hang forever.
    worker.onerror = (event: unknown) => {
      const error = new Error(
        `Database worker failed: ${(event as { message?: string })?.message ?? "unknown error"}`,
      );
      reject(error);
      for (const [id, slot] of pending) {
        pending.delete(id);
        slot.reject(error);
      }
    };
  });

  worker.postMessage({
    kind: "init",
    databasePath: options.databasePath,
    expectedMigrationId: options.expectedMigrationId,
    readonly: options.readonly,
    slowStatementThresholdMs: options.slowStatementThresholdMs ?? 0,
  });

  return {
    ready,
    client: {
      call(op, payload, actor) {
        if (closed) return Promise.reject(new Error("Database client is closed."));
        return new Promise((resolve, reject) => {
          const id = nextId++;
          // The map is heterogeneous by nature — one queue holding resolvers for
          // every operation's result type — so the erasure lives here. The type
          // contract is enforced at `call`'s signature, which is where a caller
          // can actually be held to it.
          pending.set(id, {
            op: op as string,
            sentAt: performance.now(),
            // Read BEFORE this one is added, so it counts what this operation
            // actually had to wait behind.
            inFlight: pending.size,
            resolve: resolve as (value: unknown) => void,
            reject,
          });
          worker.postMessage({ id, op, payload, actor });
        }) as Promise<DbOpResult<typeof op>>;
      },
      async close() {
        closed = true;
        for (const [id, slot] of pending) {
          pending.delete(id);
          slot.reject(new Error("Database client closed with the operation in flight."));
        }
        worker.terminate();
      },
    },
  };
}
