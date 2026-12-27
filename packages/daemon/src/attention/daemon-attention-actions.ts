import type {
  AttentionItemRecord,
  HostRecord,
  NormalizedEventRecord,
  ResolveAttentionRequest,
  SessionRecord,
  SseDelta,
} from "@agent-canvas/shared";
import type { DbClient } from "../db/worker/db-client";
import type { FetchSignedJson } from "../hosts/fleet-fan-out";
import { fleetAttentionRecords } from "./fleet-records";
import { createAttentionService } from "./service";
import {
  listAttention as listAttentionFromStore,
  persistAttention as persistAttentionToStore,
  resolveSessionAttentionItems,
} from "./store";
import { limitAttentionItem } from "../system/payload-limits";

type AttentionActionStatement = {
  all<T = Record<string, never>>(...params: unknown[]): T[];
  run(...params: unknown[]): unknown;
};

type AttentionActionDatabase = {
  prepare(sql: string): AttentionActionStatement;
};

type CreateDaemonAttentionActionsOptions = {
  db: AttentionActionDatabase;
  /** Writes for the ingest path only; every other path stays on `db`. */
  client: DbClient;
  now: () => string;
  getSession: (sessionId: string) => SessionRecord | undefined;
  pairedRemoteHosts: () => HostRecord[];
  fetchSignedJson: FetchSignedJson;
  markHostFetchFailed: (host: HostRecord) => void;
  emitDelta: (delta: SseDelta) => void;
};

export function createDaemonAttentionActions({
  db,
  client,
  now,
  getSession,
  pairedRemoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
  emitDelta,
}: CreateDaemonAttentionActionsOptions) {
  function listAttention(sessionId?: string): AttentionItemRecord[] {
    return listAttentionFromStore(db, sessionId);
  }

  /**
   * Projects the fan-out envelope down to its `records`. `GET /api/attention`
   * takes no `scope` parameter, so it is itself the endpoint paired daemons
   * fetch from each other (see `fetchRemoteAttention` below): enveloping its
   * response would hand an older daemon an object where it expects an array.
   * Attention partiality reaches the control UI through the enveloped
   * `/api/snapshot` and `/api/bootstrap` reads instead.
   */
  async function fleetAttention(): Promise<AttentionItemRecord[]> {
    const { records } = await fleetAttentionRecords({
      localAttention: listAttention(),
      remoteHosts: pairedRemoteHosts(),
      fetchRemoteAttention: (host) =>
        fetchSignedJson<AttentionItemRecord[]>(host, `${host.address}/api/attention`),
      markHostFetchFailed,
    });
    return records;
  }

  function persistAttention(item: AttentionItemRecord) {
    const bounded = limitAttentionItem(item);
    persistAttentionToStore(db, bounded);
    emitDelta({ kind: "attention", item: bounded });
  }

  /**
   * One statement, then one delta per row it actually changed — the same deltas
   * the per-item loop emitted, without the per-item writes.
   */
  function resolveSessionItems(sessionId: string, resolvedAt: string) {
    const resolved = resolveSessionAttentionItems(db, sessionId, resolvedAt);
    for (const item of resolved) emitDelta({ kind: "attention", item });
    return resolved.length;
  }

  const attentionService = createAttentionService({
    now,
    getSession,
    listAttention,
    persistAttention,
    resolveSessionItems,
    pairedRemoteHosts,
    fetchSignedJson,
    markHostFetchFailed,
  });

  function createAttentionFromEvent(event: NormalizedEventRecord) {
    attentionService.createFromEvent(event);
  }

  /**
   * The ingest path's attention creation, upserted on the worker.
   *
   * Built and bounded here, because that needs the session and nothing else;
   * only the write crosses. The delta follows the awaited write, so a client
   * cannot be shown an item that is not yet durable.
   *
   * Deciding not to create — an event type that implies no attention, or a
   * session that has gone — still happens on this connection, which is a window
   * where a session deleted mid-flight could let one item through. The upsert
   * is keyed on a derived id, so the worst case converges rather than
   * duplicating; it closes with the rest in Step 5.
   */
  async function createAttentionFromEventAsync(event: NormalizedEventRecord) {
    const item = attentionService.attentionItemForEvent(event);
    if (!item) return;
    const bounded = limitAttentionItem(item);
    await client.call("persist_attention", { item: bounded });
    emitDelta({ kind: "attention", item: bounded });
  }

  function resolveSessionAttention(sessionId: string) {
    attentionService.resolveSession(sessionId);
  }

  function resolveAttention(itemId: string, request?: ResolveAttentionRequest) {
    return attentionService.resolve(itemId, request);
  }

  return {
    listAttention,
    fleetAttention,
    persistAttention,
    createAttentionFromEvent,
    createAttentionFromEventAsync,
    resolveSessionAttention,
    resolveAttention,
  };
}
