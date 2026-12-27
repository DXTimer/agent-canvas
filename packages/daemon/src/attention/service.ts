import type {
  AttentionItemRecord,
  HostRecord,
  NormalizedEventRecord,
  ResolveAttentionRequest,
  SessionRecord,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { findOnFleet, type FetchSignedJson } from "../hosts/fleet-fan-out";
import { stableId } from "../system/ids";
import { attentionTypeForEvent } from "./records";

export function createAttentionService({
  now,
  getSession,
  listAttention,
  persistAttention,
  resolveSessionItems,
  pairedRemoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
}: {
  now: () => string;
  getSession: (sessionId: string) => SessionRecord | undefined;
  listAttention: (sessionId?: string) => AttentionItemRecord[];
  persistAttention: (item: AttentionItemRecord) => void;
  /**
   * Resolves a session's open items as one statement. Separate from
   * `persistAttention` because it is a set operation, not a record write: the
   * per-item loop it replaced read, filtered and rewrote whole rows to change
   * one column, on every terminal submit.
   */
  resolveSessionItems: (sessionId: string, resolvedAt: string) => number;
  pairedRemoteHosts: () => HostRecord[];
  fetchSignedJson: FetchSignedJson;
  markHostFetchFailed: (host: HostRecord) => void;
}) {
  /**
   * The item an event implies, or nothing.
   *
   * Split out from `createFromEvent` so the ingest path can build here and
   * persist through the worker while every other caller keeps persisting on the
   * main connection — one construction, two ways to store it. The id is derived
   * from the session and type rather than generated, which is what makes the
   * store's upsert converge if both paths ever write the same item.
   */
  const attentionItemForEvent = (event: NormalizedEventRecord): AttentionItemRecord | undefined => {
    const type = attentionTypeForEvent(event.type);
    if (!type) return undefined;
    const session = getSession(event.sessionId);
    if (!session) return undefined;
    return {
      id: stableId(`attention:${event.sessionId}:${type}`),
      hostId: session.hostId,
      sessionId: event.sessionId,
      type,
      severity: event.level === "error" || type === "failed" ? "high" : "normal",
      title: event.summary,
      body: event.body,
      suggestedActions: type === "review_ready" ? ["Review changes", "Start follow-up"] : ["Reply"],
      createdAt: event.timestamp,
      state: "open",
    };
  };

  const createFromEvent = (event: NormalizedEventRecord) => {
    const item = attentionItemForEvent(event);
    if (item) persistAttention(item);
  };

  const resolveSession = (sessionId: string) => resolveSessionItems(sessionId, now());

  const resolving = new Set<string>();
  const resolveLocal = async (itemId: string, request?: ResolveAttentionRequest) => {
    if (resolving.has(itemId)) throw httpError(409, "Attention item is already being answered.");
    resolving.add(itemId);
    try {
      const item = listAttention().find((candidate) => candidate.id === itemId);
      if (!item) throw httpError(404, `Unknown attention item: ${itemId}`);
      if (item.id.startsWith("approval:"))
        throw httpError(409, "Respond to this exact provider approval in the session composer.");
      if (item.state !== "open")
        throw httpError(409, "Attention item is no longer open. Refresh its details.");
      const expected = request?.expectedTarget;
      if (
        (request && request.itemId !== itemId) ||
        (expected &&
          (expected.hostId !== item.hostId ||
            expected.sessionId !== (item.sessionId ?? null) ||
            expected.nodeId !== (item.nodeId ?? null) ||
            expected.type !== item.type ||
            expected.createdAt !== item.createdAt ||
            expected.title !== item.title ||
            expected.body !== item.body ||
            JSON.stringify(expected.suggestedActions) !== JSON.stringify(item.suggestedActions)))
      )
        throw httpError(409, "Attention item changed. Refresh its details before answering.");
      const resolved = { ...item, state: "resolved" as const, resolvedAt: now() };
      persistAttention(resolved);
      return { item: resolved };
    } finally {
      resolving.delete(itemId);
    }
  };

  const remoteHostForItem = async (itemId: string): Promise<HostRecord | null> => {
    return findOnFleet({
      remoteHosts: pairedRemoteHosts(),
      probe: async (host) => {
        const attention = await fetchSignedJson<AttentionItemRecord[]>(
          host,
          `${host.address}/api/attention`,
        );
        return attention.some((item) => item.id === itemId) ? host : null;
      },
      onHostFailure: markHostFetchFailed,
    });
  };

  const resolve = async (itemId: string, request?: ResolveAttentionRequest) => {
    if (listAttention().some((candidate) => candidate.id === itemId)) {
      return resolveLocal(itemId, request);
    }

    const remote = await remoteHostForItem(itemId);
    if (!remote) throw httpError(404, `Unknown attention item: ${itemId}`);
    return fetchSignedJson<{ item: AttentionItemRecord }>(
      remote,
      `${remote.address}/api/attention/${encodeURIComponent(itemId)}/resolve`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request ?? { itemId }),
      },
    );
  };

  return {
    attentionItemForEvent,
    createFromEvent,
    resolveSession,
    resolveLocal,
    remoteHostForItem,
    resolve,
  };
}
