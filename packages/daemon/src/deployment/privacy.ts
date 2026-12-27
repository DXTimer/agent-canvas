import type { SseDelta } from "@agent-canvas/shared";
import type { DeploymentStore } from "./store";

const OMIT = Symbol("private-resource");
/** Fail closed for records whose owner has not been established during opt-in. */
export function deploymentResponseFilter(
  store: DeploymentStore,
  memberId: string,
  domain?: string,
  allowedProjectIds?: ReadonlySet<string>,
  allowedContextIds?: ReadonlySet<string>,
) {
  const sessionVisible = (id: unknown) =>
    typeof id === "string" && store.access("session", id, memberId) !== "none";
  const hostVisible = (id: unknown) =>
    typeof id === "string" && store.access("host", id, memberId) !== "none";
  const executionVisible = (id: unknown) =>
    typeof id === "string" &&
    store.visibleSessionIds(memberId).some((session) => store.hostForSession(session) === id);
  const projectIds = new Set<string>();
  const collectProjects = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(collectProjects);
      return;
    }
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    if (
      typeof row.projectId === "string" &&
      typeof row.contextId === "string" &&
      hostVisible(row.hostId) &&
      (!row.ownerSessionId || sessionVisible(row.ownerSessionId))
    )
      projectIds.add(row.projectId);
    for (const value of Object.values(row))
      if (value && typeof value === "object") collectProjects(value);
  };
  const filter = (value: unknown, key?: string): unknown => {
    if (Array.isArray(value))
      return value.map((item) => filter(item, key)).filter((item) => item !== OMIT);
    if (!value || typeof value !== "object") return value;
    const row = value as Record<string, unknown>;
    if (
      (key === "attention" || key === "item") &&
      row.type &&
      row.severity &&
      !sessionVisible(row.sessionId)
    )
      return OMIT;
    if (
      row.session &&
      typeof row.session === "object" &&
      !sessionVisible((row.session as { id?: unknown }).id)
    )
      return OMIT;
    if (typeof row.sessionId === "string" && !sessionVisible(row.sessionId)) return OMIT;
    if (row.runtimeAdapter && row.contextId && typeof row.id === "string") {
      if (!sessionVisible(row.id)) return OMIT;
      const sharing = store.resource("session", row.id)!;
      return {
        ...row,
        ownerMemberId: sharing.ownerMemberId,
        access: store.access("session", row.id, memberId),
        chatGptConnectionId: store.accountForSession(row.id),
      };
    }
    if ((key === "sessionLaunches" && typeof row.id === "string") || row.reservedSessionId) {
      const jobId = row.deploymentJobId as string | undefined;
      const job =
        jobId &&
        (store.db.prepare("SELECT owner_member_id FROM deployment_jobs WHERE id = ?").get(jobId) as
          | { owner_member_id: string }
          | undefined);
      if (!job || job.owner_member_id !== memberId) return OMIT;
    }
    if ((key === "hosts" || key === "host") && typeof row.id === "string") {
      if (!hostVisible(row.id)) {
        if (!executionVisible(row.id)) return OMIT;
        return {
          id: row.id,
          name: row.name,
          status: row.status,
          lastSeen: row.lastSeen,
          daemonVersion: row.daemonVersion,
          address: "",
          capabilities: Array.isArray(row.capabilities)
            ? row.capabilities
                .filter(
                  (value: { id: string }) =>
                    value.id.startsWith("runtime.") ||
                    value.id.startsWith("protocol.") ||
                    value.id.startsWith("coding."),
                )
                .map((value: Record<string, unknown>) => ({ ...value, detail: undefined }))
            : [],
          access: "read",
        };
      }
      return {
        ...row,
        access: store.access("host", String(row.id), memberId),
        resources: undefined,
        pairing: row.pairing && {
          state: (row.pairing as { state: string }).state,
          pairedAt: (row.pairing as { pairedAt?: string }).pairedAt,
          lastSeen: row.lastSeen,
          address: row.address,
        },
      };
    }
    if (
      key === "contexts" &&
      typeof row.id === "string" &&
      (!hostVisible(row.hostId) ||
        (row.ownerSessionId && !sessionVisible(row.ownerSessionId)) ||
        (allowedContextIds &&
          !allowedContextIds.has(row.id) &&
          !sessionVisible(row.ownerSessionId)))
    )
      return OMIT;
    if (
      key === "projects" &&
      typeof row.id === "string" &&
      (!projectIds.has(row.id) || (allowedProjectIds && !allowedProjectIds.has(row.id)))
    )
      return OMIT;
    if (key === "deployments" && typeof row.id === "string") {
      if (
        !hostVisible(row.hostId) ||
        (row.ownerSessionId && !sessionVisible(row.ownerSessionId)) ||
        (allowedProjectIds && !allowedProjectIds.has(String(row.projectId))) ||
        (allowedContextIds && !allowedContextIds.has(String(row.contextId)))
      )
        return OMIT;
      return { ...row, worktrees: 0 };
    }
    if (key === "providerInstances" && typeof row.id === "string") {
      if (!hostVisible(row.hostId) && !executionVisible(row.hostId)) return OMIT;
      return { ...row, config: {} };
    }
    // These aggregate domains have no member ownership yet. Do not expose legacy
    // private work through bootstrap while their direct endpoints are denied.
    const hidden = new Set([
      "secrets",
      "workspaceCleanups",
      "canvases",
      "canvasNodes",
      "canvasLinks",
      "canvasFrames",
      "pullRequests",
      "freshness",
      "failures",
    ]);
    const result: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(row)) {
      if (hidden.has(name)) {
        if (Array.isArray(item)) result[name] = [];
        continue;
      }
      if (name === "contexts" && Array.isArray(item)) {
        result[name] = filter(item, name);
        continue;
      }
      if (name === "providerInstances" && Array.isArray(item)) {
        result[name] = item
          .filter(
            (instance) =>
              hostVisible((instance as { hostId: string }).hostId) ||
              executionVisible((instance as { hostId: string }).hostId),
          )
          .map((instance) => ({ ...instance, config: {} }));
        continue;
      }
      const collection =
        domain === "providerInstances" && name === "instances"
          ? "providerInstances"
          : domain === "sessionLaunches" && name === "operations"
            ? "sessionLaunches"
            : domain === "attention" && name === "items"
              ? "attention"
              : name;
      const next = filter(item, collection);
      if (next !== OMIT) result[name] = next;
    }
    if (typeof result.total === "number" && Array.isArray(result.records))
      result.total = result.records.length;
    // Pagination is filtered before projection in the controller route; retain
    // its opaque cursor so visible results on later pages remain reachable.
    return result;
  };
  return (body: unknown, stream: boolean): unknown => {
    projectIds.clear();
    collectProjects(body);
    if (stream) {
      const delta = body as SseDelta;
      if (delta.kind === "hello" || delta.kind === "deployment_access_changed") return delta;
      if (delta.kind === "resync")
        return { kind: "resync", hostId: store.configuration()?.controllerHostId };
      if (delta.kind === "host_status") {
        const host = filter(delta.host, "host");
        return host === OMIT ? undefined : { ...delta, host };
      }
      if (
        ![
          "event",
          "runtime_event",
          "session_activity",
          "usage",
          "session_status",
          "session_launch",
          "session_deleted",
          "attention",
        ].includes(delta.kind)
      )
        return undefined;
    }
    const result = filter(body, domain);
    if (stream && result && typeof result === "object") {
      const row = result as Record<string, unknown>;
      const required: Record<string, string> = {
        event: "event",
        runtime_event: "event",
        usage: "usage",
        attention: "item",
        session_launch: "operation",
        session_status: "session",
      };
      const field = required[String(row.kind)];
      if (field && !row[field]) return undefined;
    }
    return result === OMIT ? (stream ? undefined : {}) : result;
  };
}
