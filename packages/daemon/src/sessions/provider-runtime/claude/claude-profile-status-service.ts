import type {
  ClaudeAccountStatus,
  ClaudeObservation,
  ClaudeProfileFailure,
  ClaudeProfileSnapshot,
  ClaudeRuntimeIdentity,
  ProviderInstanceRecord,
} from "@agent-canvas/shared";
import type {
  ClaudeProfileProbeInput,
  ClaudeProfileProbeResult,
  ClaudeProbeOutcome,
  ClaudeProfileObservationContext,
} from "./claude-profile-status-ports";
import { ClaudeConfigurationError } from "./claude-profile-config";
import {
  ageClaudeObservation,
  ClaudeProfileStatusError,
  profileFailure,
} from "./claude-profile-status-policy";

export type ClaudeProfileStatusRequest = ClaudeRuntimeIdentity["profile"] & { contextId?: string };
type Entry = {
  snapshot: ClaudeProfileSnapshot;
  loginRevision: string;
  controller?: AbortController;
  pending?: Promise<ClaudeProfileSnapshot>;
  waiters: number;
};
function measured<T>(
  result: ClaudeProbeOutcome<T>,
  previous: ClaudeObservation<T>,
  ttlMs: number,
  validUntil?: number,
): ClaudeObservation<T> {
  if (result.ok)
    return {
      state: "current",
      value: result.value,
      checkedAt: new Date(result.checkedAt).toISOString(),
      validUntil: new Date(
        Math.min(result.checkedAt + ttlMs, validUntil ?? Infinity),
      ).toISOString(),
    };
  if (
    result.error.code !== "login_required" &&
    (previous.state === "current" || previous.state === "stale")
  )
    return { ...previous, state: "stale", error: result.error };
  return { state: "unavailable", error: result.error };
}
const accountKey = (value: ClaudeAccountStatus) =>
  JSON.stringify([
    value.accountId,
    value.organizationId,
    value.email,
    value.authMode,
    value.apiProvider,
  ]);

/** Profile/account decisions live here; the SDK and host effects are injected ports. */
export function createClaudeProfileStatusService(options: {
  hostId: string;
  now(): number;
  readProfile(id: string): ProviderInstanceRecord | undefined;
  resolve(
    instance: ProviderInstanceRecord,
    contextId?: string,
  ): Promise<ClaudeProfileObservationContext>;
  probe(input: ClaudeProfileProbeInput): Promise<ClaudeProfileProbeResult>;
  assertCanCheck(): void;
  ttlMs?: number;
  queueTimeoutMs?: number;
}) {
  const cache = new Map<string, Entry>();
  const scopes = new Map<string, Promise<void>>();
  const ttl = options.ttlMs ?? 60_000;
  const fail = (code: ClaudeProfileFailure["code"], message: string, operation: "read" | "check") =>
    new ClaudeProfileStatusError(profileFailure(code, message, operation));
  const prepare = async (request: ClaudeProfileStatusRequest, operation: "read" | "check") => {
    if (request.hostId !== options.hostId)
      throw fail("forbidden", "The profile belongs to another host.", operation);
    const profile = options.readProfile(request.instanceId);
    if (!profile || profile.hostId !== options.hostId)
      throw fail("not_found", "Claude profile was not found on this host.", operation);
    if (profile.kind !== "claude-code" || !["claude-sdk", "claude-pty"].includes(profile.transport))
      throw fail("unsupported", "This profile does not support Claude account checks.", operation);
    try {
      const context = await options.resolve(profile, request.contextId);
      const identity = context.runtime.identity;
      const key = JSON.stringify([
        identity,
        context.cwd,
        context.loginRevision,
        context.environmentRevision,
        request.contextId,
      ]);
      return { context, key };
    } catch (error) {
      if (error instanceof ClaudeProfileStatusError)
        throw new ClaudeProfileStatusError({ ...error.failure, operation });
      if (error instanceof ClaudeConfigurationError)
        throw fail(error.code, error.message, operation);
      throw fail(
        "provider_unavailable",
        "Claude profile configuration could not be resolved.",
        operation,
      );
    }
  };
  const invalidate = (instanceId?: string) => {
    for (const [key, entry] of cache)
      if (!instanceId || entry.snapshot.profile.instanceId === instanceId) {
        cache.delete(key);
        entry.controller?.abort();
      }
  };
  const select = (
    request: ClaudeProfileStatusRequest,
    prepared: Awaited<ReturnType<typeof prepare>>,
  ) => {
    const { context, key } = prepared;
    for (const [oldKey, entry] of cache) {
      if (
        oldKey !== key &&
        ((entry.snapshot.identity.credentialScopeKey ===
          context.runtime.identity.credentialScopeKey &&
          entry.loginRevision !== context.loginRevision) ||
          (entry.snapshot.profile.instanceId === request.instanceId &&
            entry.snapshot.configRevision !== context.runtime.identity.configRevision))
      ) {
        cache.delete(oldKey);
        entry.controller?.abort();
      }
    }
    let entry = cache.get(key);
    if (!entry) {
      if (cache.size >= 128) {
        const oldest = [...cache].find(([, candidate]) => !candidate.pending);
        if (!oldest) throw fail("busy", "Too many Claude profile checks are in progress.", "check");
        cache.delete(oldest[0]);
      }
      entry = {
        loginRevision: context.loginRevision,
        waiters: 0,
        snapshot: {
          protocolVersion: 1,
          profile: context.runtime.identity.profile,
          configRevision: context.runtime.identity.configRevision,
          identity: context.runtime.identity,
          cwd: context.cwd,
          contextId: request.contextId,
          account: { state: "unknown" },
          quota: { state: "unknown" },
        },
      };
      cache.set(key, entry);
    }
    return entry;
  };
  const present = (entry: Entry) =>
    structuredClone({
      ...entry.snapshot,
      account: ageClaudeObservation(entry.snapshot.account, options.now()),
      quota: ageClaudeObservation(entry.snapshot.quota, options.now()),
    });
  const read = async (request: ClaudeProfileStatusRequest) =>
    present(select(request, await prepare(request, "read")));
  const check = async (
    request: ClaudeProfileStatusRequest,
    signal?: AbortSignal,
  ): Promise<ClaudeProfileSnapshot> => {
    if (signal?.aborted) throw fail("cancelled", "Claude account check was cancelled.", "check");
    try {
      options.assertCanCheck();
    } catch {
      throw fail("forbidden", "Account checks require write access on the owning host.", "check");
    }
    const prepared = await prepare(request, "check");
    const entry = select(request, prepared);
    if (!entry.pending) {
      const controller = new AbortController();
      entry.controller = controller;
      const scope = prepared.context.runtime.identity.credentialScopeKey;
      const previous = scopes.get(scope) ?? Promise.resolve();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, options.queueTimeoutMs ?? 20_000);
      const work = previous.then(async () => {
        if (controller.signal.aborted)
          throw fail("cancelled", "Claude account check was cancelled.", "check");
        const admitted = await prepare(request, "check");
        if (admitted.key !== prepared.key || cache.get(prepared.key) !== entry)
          throw fail(
            "identity_changed",
            "Claude profile or login changed before its account check.",
            "check",
          );
        try {
          options.assertCanCheck();
        } catch {
          throw fail(
            "forbidden",
            "Account checks require write access on the owning host.",
            "check",
          );
        }
        if (controller.signal.aborted)
          throw fail("cancelled", "Claude account check was cancelled.", "check");
        // The adapter owns independent initialization and usage deadlines. The
        // queue deadline must not erase successful initialization during usage.
        clearTimeout(timer);
        return options.probe({ ...admitted.context, signal: controller.signal });
      });
      const tail = work.then(
        () => {},
        () => {},
      );
      scopes.set(scope, tail);
      void tail.finally(() => {
        if (scopes.get(scope) === tail) scopes.delete(scope);
      });
      entry.pending = (async () => {
        let onAbort: (() => void) | undefined;
        try {
          const result = await Promise.race([
            work,
            new Promise<never>((_resolve, reject) => {
              onAbort = () =>
                reject(
                  fail(
                    timedOut ? "busy" : "cancelled",
                    timedOut
                      ? "Claude account check timed out."
                      : "Claude account check was cancelled.",
                    "check",
                  ),
                );
              controller.signal.addEventListener("abort", onAbort, { once: true });
            }),
          ]);
          const current = await prepare(request, "check");
          if (
            current.key !== prepared.key ||
            cache.get(prepared.key) !== entry ||
            controller.signal.aborted
          )
            throw fail(
              "identity_changed",
              "Claude profile or login changed during its account check.",
              "check",
            );
          let oldQuota = entry.snapshot.quota;
          if (result.account.ok) {
            for (const [otherKey, other] of cache)
              if (
                other.snapshot.identity.credentialScopeKey === scope &&
                (other.snapshot.account.state === "current" ||
                  other.snapshot.account.state === "stale") &&
                accountKey(other.snapshot.account.value) !== accountKey(result.account.value)
              ) {
                if (otherKey === prepared.key) oldQuota = { state: "unknown" };
                else if (
                  other.snapshot.account.value.authMode === "subscription" &&
                  result.account.value.authMode === "subscription"
                ) {
                  cache.delete(otherKey);
                  other.controller?.abort();
                }
              }
          } else if (result.account.error.code === "login_required")
            oldQuota = { state: "unknown" };
          const reset = result.quota.ok
            ? Math.min(
                ...result.quota.value.windows.map((w) =>
                  w.resetsAt ? Date.parse(w.resetsAt) : Infinity,
                ),
              )
            : undefined;
          entry.snapshot = {
            ...entry.snapshot,
            account: measured(result.account, entry.snapshot.account, ttl),
            quota: measured(result.quota, oldQuota, ttl, reset),
          };
          return present(entry);
        } finally {
          clearTimeout(timer);
          if (onAbort) controller.signal.removeEventListener("abort", onAbort);
          entry.pending = undefined;
          entry.controller = undefined;
        }
      })();
    }
    // One caller cancelling cannot abort another caller's shared probe.
    entry.waiters++;
    const pending = entry.pending;
    let release: (() => void) | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          release = () => reject(fail("cancelled", "Claude account check was cancelled.", "check"));
          if (signal?.aborted) release();
          else signal?.addEventListener("abort", release, { once: true });
        }),
      ]);
    } finally {
      if (release) signal?.removeEventListener("abort", release);
      if (--entry.waiters === 0) entry.controller?.abort();
    }
  };
  return { read, check, invalidate };
}
export type ClaudeProfileStatusService = ReturnType<typeof createClaudeProfileStatusService>;
