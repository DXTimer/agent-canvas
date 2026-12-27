import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/**
 * A minimal JSON-RPC 2.0 client over a spawned process's stdio, framed as
 * newline-delimited JSON (NDJSON) — the framing `codex app-server` uses on
 * `stdio://` (verified empirically: one JSON object per line, responses shaped
 * `{"id":N,"result":…}` with no echoed `jsonrpc`, notifications `{"method":…}`
 * with no `id`, and server-initiated requests carrying both `id` and `method`).
 *
 * This is deliberately transport-only: no Codex specifics, no external RPC
 * framework. It correlates responses to requests by id, dispatches server
 * notifications and server-initiated requests to registered handlers, and maps
 * response errors onto rejected promises.
 */

export type JsonRpcId = number | string;

export type JsonRpcErrorObject = {
  code: number;
  message: string;
  data?: unknown;
};

/** Reserved-ish codes this client raises for transport-level failures. */
export const JSON_RPC_INTERNAL_ERROR = -32603;
export const JSON_RPC_CONNECTION_CLOSED = -32001;
export const JSON_RPC_TIMEOUT = -32002;

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export type JsonRpcNotificationHandler = (method: string, params: unknown) => void;

export type JsonRpcServerRequestHandler = (method: string, id: JsonRpcId, params: unknown) => void;

export type JsonRpcWritable = Pick<Writable, "write"> &
  Partial<
    Pick<
      Writable,
      | "destroyed"
      | "closed"
      | "writable"
      | "writableEnded"
      | "writableFinished"
      | "errored"
      | "on"
      | "off"
    >
  >;

export type JsonRpcStdioClientDeps = {
  /** The child process's stdin — outbound messages are written here. */
  stdin: JsonRpcWritable;
  /** The child process's stdout — inbound NDJSON is read from here. */
  stdout: Pick<Readable, "on">;
  /**
   * Registers a callback for the underlying process/stream closing so pending
   * requests reject instead of hanging. Optional (tests may drive close via
   * `dispose()`), but the real provider always wires the child's `exit`.
   */
  onExit?: (handler: () => void) => void;
  /** Optional sink for lines that fail to parse as JSON (defaults to ignoring). */
  onMalformedLine?: (line: string) => void;
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  method: string;
  startedAt: number;
  timer?: ReturnType<typeof setTimeout>;
};

export class JsonRpcStdioClient {
  private readonly stdin: JsonRpcWritable;
  private readonly responseWrites = new Set<(reason: Error) => void>();
  private readonly onMalformedLine?: (line: string) => void;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private notificationHandler?: JsonRpcNotificationHandler;
  private serverRequestHandler?: JsonRpcServerRequestHandler;
  private buffer = "";
  private readonly decoder = new StringDecoder("utf8");
  private nextId = 1;
  private closed = false;
  private decodeFailures = 0;
  private malformedFrames = 0;
  private unknownEvents = 0;
  private timeouts = 0;
  private lastDecodeFailure?: { at: string; byteLength: number };
  private lastUnknownEvent?: { at: string; method: string };
  private readonly uncertainRequests = new Map<
    JsonRpcId,
    {
      method: string;
      startedAt: number;
      onLateResult?: (result: unknown) => void;
      expiresAt: number;
      expiry?: ReturnType<typeof setTimeout>;
    }
  >();

  /** Metadata only: never retain native payloads, prompts, credentials or malformed line contents. */
  diagnostics() {
    const now = Date.now();
    const pending = [...this.pending.values()].map(({ method, startedAt }) => ({
      method,
      ageMs: now - startedAt,
    }));
    return {
      closed: this.closed,
      decodeFailures: this.decodeFailures,
      malformedFrames: this.malformedFrames,
      unknownEvents: this.unknownEvents,
      timeouts: this.timeouts,
      lastDecodeFailure: this.lastDecodeFailure,
      lastUnknownEvent: this.lastUnknownEvent,
      pendingCount: pending.length,
      oldestPendingAgeMs: Math.max(0, ...pending.map((entry) => entry.ageMs)),
      pending: pending.slice(0, 20),
      uncertain: [...this.uncertainRequests.values()]
        .map(({ method, startedAt }) => ({ method, ageMs: now - startedAt }))
        .slice(-20),
    };
  }

  recordUnknownEvent(method: string): void {
    this.unknownEvents += 1;
    this.lastUnknownEvent = { at: new Date().toISOString(), method: method.slice(0, 160) };
  }

  constructor(deps: JsonRpcStdioClientDeps) {
    this.stdin = deps.stdin;
    this.onMalformedLine = deps.onMalformedLine;
    deps.stdout.on("data", (chunk: Buffer | string) => this.ingest(chunk));
    deps.onExit?.(() => this.dispose());
    // A pipe can fail before its process exits. Keep an error listener for its
    // lifetime, including errors emitted just after a failed write callback.
    this.stdin.on?.("error", (error: Error) => this.dispose(error));
    this.stdin.on?.("close", () => this.dispose());
    this.stdin.on?.("finish", () => this.dispose());
  }

  /** Register the handler for server-to-client notifications (no `id`). */
  onNotification(handler: JsonRpcNotificationHandler): void {
    this.notificationHandler = handler;
  }

  /** Register the handler for server-initiated requests (`id` + `method`). */
  onServerRequest(handler: JsonRpcServerRequestHandler): void {
    this.serverRequestHandler = handler;
  }

  /**
   * Issue a request and resolve with its `result` (or reject with a
   * `JsonRpcError` on an error response, timeout, or connection close).
   */
  request(
    method: string,
    params?: unknown,
    options?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      onLateResult?: (result: unknown) => void;
    },
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        new JsonRpcError(JSON_RPC_CONNECTION_CLOSED, `JSON-RPC connection is closed (${method}).`),
      );
    }
    if (options?.signal?.aborted)
      return Promise.reject(new Error(`JSON-RPC request cancelled (${method}).`));
    const id = this.nextId++;
    const promise = new Promise<unknown>((resolve, reject) => {
      const abort = () =>
        this.settleReject(id, new Error(`JSON-RPC request cancelled (${method}).`));
      const cleanup = () => options?.signal?.removeEventListener("abort", abort);
      const entry: PendingRequest = {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (reason) => {
          cleanup();
          reject(reason);
        },
        method,
        startedAt: Date.now(),
      };
      options?.signal?.addEventListener("abort", abort, { once: true });
      if (options?.timeoutMs != null) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          this.timeouts += 1;
          const uncertain = {
            method,
            startedAt: entry.startedAt,
            onLateResult: options?.onLateResult,
            expiresAt: Date.now() + 5 * 60_000,
            expiry: undefined as ReturnType<typeof setTimeout> | undefined,
          };
          if (uncertain.onLateResult) {
            uncertain.expiry = setTimeout(() => {
              uncertain.onLateResult = undefined;
            }, 5 * 60_000);
            uncertain.expiry.unref?.();
          }
          this.uncertainRequests.set(id, uncertain);
          if (this.uncertainRequests.size > 20) {
            const oldest = this.uncertainRequests.keys().next().value!;
            clearTimeout(this.uncertainRequests.get(oldest)?.expiry);
            this.uncertainRequests.delete(oldest);
          }
          entry.reject(
            new JsonRpcError(
              JSON_RPC_TIMEOUT,
              `JSON-RPC request "${method}" timed out after ${options.timeoutMs}ms.`,
            ),
          );
        }, options.timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
    });
    try {
      this.writeMessage({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      this.settleReject(id, error);
    }
    return promise;
  }

  /** Fire a client-to-server notification (no response expected). */
  notify(method: string, params?: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  /** Confirm local pipe completion, never merely that write() was called. */
  respond(id: JsonRpcId, result: unknown): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let returned = false;
      let callbackDone = false;
      let needsDrain = false;
      let drained = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.stdin.off?.("drain", onDrain);
        this.responseWrites.delete(fail);
        if (error) reject(error);
        else resolve();
      };
      const fail = (error: Error) => finish(error);
      const complete = () => {
        if (!returned || !callbackDone || (needsDrain && !drained)) return;
        // Re-check after the callback stack: close/error may race completion.
        queueMicrotask(() => finish(this.responseWriteError()));
      };
      const onDrain = () => {
        drained = true;
        complete();
      };
      const timer = setTimeout(
        () =>
          fail(new JsonRpcError(JSON_RPC_TIMEOUT, "JSON-RPC response write completion timed out.")),
        30_000,
      );
      timer.unref?.();
      const unavailable = this.responseWriteError();
      if (unavailable) {
        finish(unavailable);
        return;
      }
      this.responseWrites.add(fail);
      this.stdin.on?.("drain", onDrain);
      try {
        const ready = this.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`,
          (error?: Error | null) => {
            if (error) {
              finish(error);
              return;
            }
            callbackDone = true;
            complete();
          },
        );
        needsDrain = !ready;
        returned = true;
        complete();
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private responseWriteError(): Error | undefined {
    if (this.stdin.errored) return this.stdin.errored;
    if (
      this.closed ||
      this.stdin.destroyed ||
      this.stdin.closed ||
      this.stdin.writable === false ||
      this.stdin.writableEnded ||
      this.stdin.writableFinished
    )
      return new JsonRpcError(
        JSON_RPC_CONNECTION_CLOSED,
        "JSON-RPC connection is closed or stdin is not writable (response).",
      );
  }

  /** Answer a server-initiated request with an error. */
  respondError(id: JsonRpcId, error: JsonRpcErrorObject): void {
    this.writeMessage({ jsonrpc: "2.0", id, error });
  }

  /**
   * Reject all in-flight requests and mark the client closed. Idempotent. The
   * provider calls this (or wires it via `onExit`) when the child process ends;
   * the child's lifecycle is owned by the caller, not this transport.
   */
  dispose(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer = "";
    this.decoder.end();
    this.notificationHandler = undefined;
    this.serverRequestHandler = undefined;
    for (const uncertain of this.uncertainRequests.values()) {
      clearTimeout(uncertain.expiry);
      uncertain.onLateResult = undefined;
    }
    for (const fail of [...this.responseWrites])
      fail(
        reason ??
          new JsonRpcError(
            JSON_RPC_CONNECTION_CLOSED,
            "JSON-RPC connection closed during response write.",
          ),
      );
    const inflight = [...this.pending.values()];
    this.pending.clear();
    for (const entry of inflight) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(
        new JsonRpcError(
          JSON_RPC_CONNECTION_CLOSED,
          `JSON-RPC connection closed before "${entry.method}" responded.`,
        ),
      );
    }
  }

  private settleReject(id: JsonRpcId, reason: unknown): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject(reason);
  }

  private writeMessage(message: Record<string, unknown>): void {
    this.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private ingest(chunk: Buffer | string): void {
    if (this.closed) return;
    // Pipe chunks may split a multibyte code point even inside a valid JSON line.
    this.buffer += this.decoder.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    let newlineIndex = this.buffer.indexOf("\n");
    while (!this.closed && newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line) this.dispatchLine(line);
      newlineIndex = this.buffer.indexOf("\n");
    }
  }

  private dispatchLine(line: string): void {
    if (this.closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.decodeFailures += 1;
      this.lastDecodeFailure = {
        at: new Date().toISOString(),
        byteLength: Buffer.byteLength(line),
      };
      this.onMalformedLine?.(line);
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.malformedFrames += 1;
      return;
    }
    const record = parsed as Record<string, unknown>;
    const hasId = record.id !== undefined && record.id !== null;
    const method = typeof record.method === "string" ? record.method : undefined;

    if (method !== undefined && hasId) {
      // Server-initiated request (approval / elicitation): id + method.
      this.serverRequestHandler?.(method, record.id as JsonRpcId, record.params);
      return;
    }
    if (method !== undefined) {
      // Notification: method, no id.
      this.notificationHandler?.(method, record.params);
      return;
    }
    if (hasId) {
      // Response to one of our requests: id, no method.
      this.dispatchResponse(record.id as JsonRpcId, record);
    } else this.malformedFrames += 1;
  }

  private dispatchResponse(id: JsonRpcId, record: Record<string, unknown>): void {
    const uncertain = this.uncertainRequests.get(id);
    this.uncertainRequests.delete(id);
    clearTimeout(uncertain?.expiry);
    const entry = this.pending.get(id);
    if (!entry) {
      if (
        !this.closed &&
        uncertain &&
        Date.now() < uncertain.expiresAt &&
        (record.error === undefined || record.error === null)
      )
        uncertain?.onLateResult?.(record.result);
      return;
    }
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (record.error !== undefined && record.error !== null) {
      const error = record.error as Partial<JsonRpcErrorObject>;
      entry.reject(
        new JsonRpcError(
          typeof error.code === "number" ? error.code : JSON_RPC_INTERNAL_ERROR,
          typeof error.message === "string" ? error.message : "JSON-RPC error.",
          error.data,
        ),
      );
      return;
    }
    entry.resolve(record.result);
  }
}
