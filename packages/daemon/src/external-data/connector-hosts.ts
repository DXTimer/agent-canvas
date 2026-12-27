import { Readable } from "node:stream";
import type {
  CaptureSourceResponse,
  DataConnectionRecord,
  DiscoveredSourceItem,
  HostRecord,
  TestConnectionResponse,
  UpdateDataConnectionRequest,
} from "@agent-canvas/shared";
import { hostDaemonAddress } from "../hosts/records";
import { stableId } from "../system/ids";
import type { createExternalDataActions } from "./actions";
import type { createCaptureStore } from "./capture-store";
import type { createContentStore } from "./content-store";
import type { ExternalDataAuditRecorder } from "./audit";

type Actions = ReturnType<typeof createExternalDataActions>;
type CaptureStore = ReturnType<typeof createCaptureStore>;
type ContentStore = ReturnType<typeof createContentStore>;
type CaptureRequest = {
  connectionId: string;
  canvasId?: string;
  position?: { x: number; y: number };
};

export function createConnectorHostDistribution({
  localHostId,
  actions,
  captureStore,
  contentStore,
  listHosts,
  assertHostWritable,
  fetchSignedJson,
  signedRequestHeaders,
  maxTransferBytes = 512 * 1024 * 1024,
  recordAudit,
}: {
  localHostId: string;
  actions: Actions;
  captureStore: CaptureStore;
  contentStore: ContentStore;
  listHosts: () => HostRecord[];
  assertHostWritable: (host: HostRecord, action: string) => void;
  fetchSignedJson: <T>(
    host: HostRecord,
    url: string,
    timeoutMs?: number,
    init?: RequestInit,
  ) => Promise<T>;
  signedRequestHeaders: (targetUrl: string, init?: RequestInit) => Headers;
  maxTransferBytes?: number;
  recordAudit?: ExternalDataAuditRecorder;
}) {
  const remoteFor = (connectionId: string) => {
    const connection = actions.getConnection(connectionId);
    if (!connection) throw new Error(`Unknown data connection: ${connectionId}`);
    if (connection.connectorHostId === localHostId) return undefined;
    const host = listHosts().find((candidate) => candidate.id === connection.connectorHostId);
    if (!host) throw new Error(`Unknown connector host: ${connection.connectorHostId}`);
    assertHostWritable(host, "External data connector access");
    assertConfidentialTransport(host);
    return { connection, host };
  };

  const provision = async (connection: DataConnectionRecord, host: HostRecord) => {
    if (
      connection.credentialBindingRef === `daemon:${host.id}` &&
      connection.syncPolicy._remoteIntegrationInstanceId === connection.id
    ) {
      const remote = await fetchSignedJson<DataConnectionRecord>(
        host,
        `${hostDaemonAddress(host)}/api/data-connections/${encodeURIComponent(connection.id)}`,
      );
      if (
        remote.id !== connection.id ||
        remote.connectorHostId !== host.id ||
        remote.status !== "active" ||
        !remote.credentialBindingRef?.startsWith("integration-binding:")
      ) {
        throw new Error("Remote integration connection is unavailable or mislabeled.");
      }
      return remote;
    }
    const url = `${hostDaemonAddress(host)}/api/data-connections/${encodeURIComponent(connection.id)}/provision`;
    return fetchSignedJson<DataConnectionRecord>(host, url, 30_000, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connection, canonicalHostId: localHostId }),
    });
  };

  const bindCredential = async (connectionId: string, value: string) => {
    const remote = remoteFor(connectionId);
    if (!remote) return actions.bindConnectionCredential(connectionId, value);
    await provision(remote.connection, remote.host);
    const url = `${hostDaemonAddress(remote.host)}/api/data-connections/${encodeURIComponent(connectionId)}/credential`;
    await fetchSignedJson<DataConnectionRecord>(remote.host, url, 30_000, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value }),
    });
    const bound = actions.markRemoteCredentialBound(connectionId, remote.host.id);
    recordAudit?.({
      action: "connection.remote-credential-bind",
      actorKind: "user",
      connectionId,
      targetHostId: remote.host.id,
      outcome: "succeeded",
      policyDecision: "secret sent only to configured connector host",
    });
    return bound;
  };

  const deprovision = async (connection: DataConnectionRecord, host: HostRecord) => {
    const url = `${hostDaemonAddress(host)}/api/data-connections/${encodeURIComponent(connection.id)}/deprovision`;
    await fetchSignedJson(host, url, 30_000, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ canonicalHostId: localHostId }),
    });
  };

  const updateConnection = async (connectionId: string, request: UpdateDataConnectionRequest) => {
    const { connection: current, connectorHostId } = actions.validateConnectionUpdate(
      connectionId,
      request,
    );
    if (connectorHostId !== current.connectorHostId && current.connectorHostId !== localHostId) {
      const remote = remoteFor(connectionId)!;
      await deprovision(remote.connection, remote.host);
    }
    return actions.updateConnection(connectionId, request);
  };

  const deleteConnection = async (connectionId: string) => {
    actions.assertConnectionDeletable(connectionId);
    const remote = remoteFor(connectionId);
    if (remote) await deprovision(remote.connection, remote.host);
    return actions.deleteConnection(connectionId);
  };

  const testConnection = async (
    connectionId: string,
    localTest: () => Promise<TestConnectionResponse>,
  ) => {
    const remote = remoteFor(connectionId);
    if (!remote) return localTest();
    await provision(remote.connection, remote.host);
    const url = `${hostDaemonAddress(remote.host)}/api/data-connections/${encodeURIComponent(connectionId)}/test`;
    return fetchSignedJson<TestConnectionResponse>(remote.host, url, 30_000, { method: "POST" });
  };

  const capture = async <T extends CaptureRequest>(
    path: string,
    request: T,
    localCapture: () => Promise<CaptureSourceResponse>,
    signal?: AbortSignal,
  ): Promise<CaptureSourceResponse> => {
    const remote = remoteFor(request.connectionId);
    if (!remote) return localCapture();
    await provision(remote.connection, remote.host);
    const remoteRequest = { ...request, canvasId: undefined, position: undefined };
    const url = `${hostDaemonAddress(remote.host)}${path}`;
    const captured = await fetchSignedJson<CaptureSourceResponse>(remote.host, url, 5 * 60_000, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(remoteRequest),
      signal,
    });
    assertRemoteCapture(captured, request.connectionId, maxTransferBytes);
    for (const entry of captured.revision.contentManifest) {
      if (await contentStore.verify(entry.blobSha256)) continue;
      const blobTarget = new URL(
        `/api/content/blobs/${entry.blobSha256}`,
        hostDaemonAddress(remote.host),
      );
      blobTarget.searchParams.set("connectionId", request.connectionId);
      blobTarget.searchParams.set("sourceItemId", captured.item.id);
      const blobUrl = blobTarget.toString();
      const init = { method: "GET" } satisfies RequestInit;
      const response = await fetch(blobUrl, {
        ...init,
        headers: signedRequestHeaders(blobUrl, init),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)])
          : AbortSignal.timeout(5 * 60_000),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(
          `Connector host blob transfer failed (${response.status}): ${entry.blobSha256}`,
        );
      }
      const declaredSize = Number(response.headers.get("content-length") ?? "");
      if (declaredSize !== entry.sizeBytes) {
        await response.body.cancel();
        throw new Error(`Connector host blob size mismatch: ${entry.blobSha256}`);
      }
      await contentStore.putStream({
        stream: Readable.from(response.body as AsyncIterable<Uint8Array>),
        mediaType: entry.mediaType,
        expectedSha256: entry.blobSha256,
        expectedSizeBytes: entry.sizeBytes,
        replicaKind: "main",
        writeStorageClass: "managed",
        writeEvictable: false,
      });
      recordAudit?.({
        action: "connector-blob.import",
        connectionId: request.connectionId,
        sourceHostId: remote.host.id,
        targetHostId: localHostId,
        bytes: entry.sizeBytes,
        outcome: "succeeded",
        detail: { blobSha256: entry.blobSha256 },
      });
    }
    const canonical = await captureStore.persist({
      connectionId: request.connectionId,
      externalId: captured.item.externalId,
      externalUrl: captured.item.externalUrl,
      kind: captured.item.kind,
      title: captured.item.title,
      externalRevision: captured.revision.externalRevision,
      sourceUpdatedAt: captured.revision.sourceUpdatedAt,
      metadata: captured.revision.metadata,
      representations: captured.revision.contentManifest.map((entry) => ({
        blobSha256: entry.blobSha256,
        mediaType: entry.mediaType,
        fileName: entry.fileName,
        role: entry.role,
      })),
      trustLevel: captured.revision.trustLevel,
      sensitivity: captured.revision.sensitivity,
      sourceState: captured.item.state,
      canvasId: request.canvasId,
      position: request.position,
    });
    const acknowledgeUrl = `${hostDaemonAddress(remote.host)}/api/data-sources/staging/${encodeURIComponent(captured.item.id)}/ack`;
    await fetchSignedJson(remote.host, acknowledgeUrl, 30_000, { method: "POST" });
    return canonical;
  };

  const discover = async <T extends { items: DiscoveredSourceItem[] }>(
    path: string,
    request: { connectionId: string },
    localDiscover: () => Promise<T>,
  ): Promise<T> => {
    const remote = remoteFor(request.connectionId);
    if (!remote) return localDiscover();
    await provision(remote.connection, remote.host);
    const result = await fetchSignedJson<T>(
      remote.host,
      `${hostDaemonAddress(remote.host)}${path}`,
      60_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
    captureStore.persistDiscovery(request.connectionId, result.items);
    for (const item of result.items) {
      const stagingId = stableId(`source-item:${request.connectionId}:${item.externalId}`);
      const acknowledgeUrl = `${hostDaemonAddress(remote.host)}/api/data-sources/staging/${encodeURIComponent(stagingId)}/ack`;
      await fetchSignedJson(remote.host, acknowledgeUrl, 30_000, { method: "POST" });
    }
    return result;
  };

  return {
    bindCredential,
    updateConnection,
    deleteConnection,
    testConnection,
    capture,
    discover,
    provision,
  };
}

function assertRemoteCapture(
  captured: CaptureSourceResponse,
  connectionId: string,
  maxTransferBytes: number,
) {
  if (captured.item.connectionId !== connectionId) {
    throw new Error("Connector host returned a capture for the wrong connection.");
  }
  if (captured.revision.sourceItemId !== captured.item.id) {
    throw new Error("Connector host returned mismatched source identity.");
  }
  if (
    captured.item.state !== "ready_on_main" &&
    captured.item.state !== "ready_on_host" &&
    captured.item.state !== "host_bound" &&
    captured.item.state !== "source_available"
  ) {
    throw new Error("Connector host returned an invalid capture availability state.");
  }
  if (captured.revision.contentManifest.length > 10_000) {
    throw new Error("Connector host capture has too many representations.");
  }
  const blobByHash = new Map(captured.blobs.map((blob) => [blob.sha256, blob]));
  for (const entry of captured.revision.contentManifest) {
    if (
      !/^[a-f0-9]{64}$/.test(entry.blobSha256) ||
      !Number.isSafeInteger(entry.sizeBytes) ||
      entry.sizeBytes < 0
    ) {
      throw new Error("Connector host returned malformed blob metadata.");
    }
    const blob = blobByHash.get(entry.blobSha256);
    if (!blob || blob.sizeBytes !== entry.sizeBytes || blob.mediaType !== entry.mediaType) {
      throw new Error(`Connector host returned invalid blob metadata: ${entry.blobSha256}`);
    }
  }
  const size = captured.revision.contentManifest.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  if (size > maxTransferBytes) {
    throw new Error(`Connector host capture exceeds ${maxTransferBytes} transfer bytes.`);
  }
}

function assertConfidentialTransport(host: HostRecord) {
  const protocol = new URL(hostDaemonAddress(host)).protocol;
  if (protocol !== "https:" && host.reachableVia !== "tailscale" && host.reachableVia !== "ssh") {
    throw new Error(
      `Connector host ${host.id} requires HTTPS, Tailscale, or an SSH tunnel for secret and provider data.`,
    );
  }
}
