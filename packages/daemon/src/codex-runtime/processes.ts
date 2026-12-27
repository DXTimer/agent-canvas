import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import type { CodexRuntimeIdentity, CodexRuntimeLease } from "@agent-canvas/shared";

const leases = new Map<string, CodexRuntimeLease>();
const identities = new WeakMap<object, CodexRuntimeIdentity>();
let resolveIdentity: ((binary: string) => CodexRuntimeIdentity | undefined) | undefined;
export function setCodexIdentityResolver(resolver: typeof resolveIdentity) {
  resolveIdentity = resolver;
}
export function codexProcessIdentity(child: object) {
  return identities.get(child);
}
export function codexRuntimeLeases() {
  return [...leases.values()];
}
export function trackCodexProcess(child: ChildProcess, binary: string, sessionId?: string) {
  const tracked = leaseCodexRuntime(child, binary, sessionId, child.pid);
  child.once("exit", tracked.release);
  child.once("error", tracked.release);
  return tracked.identity;
}
export function leaseCodexRuntime(owner: object, binary: string, sessionId?: string, pid?: number) {
  let executable = binary;
  try {
    executable = realpathSync(binary);
  } catch {
    /* Keep explicit spelling for unknown runtimes. */
  }
  const runtime =
    resolveIdentity?.(executable) ??
    resolveIdentity?.(binary) ??
    ({
      id: "unknown",
      source: "external",
      executable,
      version: "unknown",
      fingerprint: "unknown",
      generation: randomUUID(),
    } as CodexRuntimeIdentity);
  const identity = { ...runtime };
  identities.set(owner, identity);
  const id = randomUUID();
  leases.set(id, { id, runtime: identity, sessionId, pid, startedAt: new Date().toISOString() });
  const release = () => leases.delete(id);
  return { identity, release };
}
