import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative } from "node:path";
import type {
  AddContextPackageResourcesRequest,
  CaptureManagedFileRequest,
  CaptureSourceResponse,
  ContextPackageResourceRecord,
  CreateDataConnectionRequest,
  DeleteDataConnectionResponse,
  DataConnectionRecord,
  SourceItemRecord,
  SourceRevisionRecord,
  SourceSensitivity,
  PlaceSourceOnCanvasRequest,
  PlaceSourceOnCanvasResponse,
  TestConnectionResponse,
  UpdateDataConnectionRequest,
} from "@agent-canvas/shared";
import { DATA_CONNECTION_KINDS } from "@agent-canvas/shared";
import { createGraphManager } from "../canvas/graph-manager";
import { touchCanvas } from "../canvas/store";
import { stableId } from "../system/ids";
import { mediaTypeForPath, withVerifiedRegularFile } from "./content-store";
import type { ExternalDataDatabase } from "./database";
import {
  contextPackageResourceFromRow,
  dataConnectionFromRow,
  sourceItemFromRow,
  sourceRevisionFromRow,
} from "./records";
import type { ReturnTypeOfContentStore } from "./types";
import type { ExternalDataAuditRecorder } from "./audit";

type ExternalDataActionsOptions = {
  db: ExternalDataDatabase;
  contentStore: ReturnTypeOfContentStore;
  hostId: string;
  now: () => string;
  assertLocalWritable: (action: string) => void;
  assertLocalPathApproved: (path: string, action: string) => void;
  maxManagedFileBytes?: number;
  emitCanvasDelta?: (canvasId: string) => void;
  indexRevision?: (itemId: string, revisionId: string) => Promise<void>;
  recordAudit?: ExternalDataAuditRecorder;
  resolveCredentialBinding?: (
    connection: DataConnectionRecord,
    bindingRef: string,
  ) => string | undefined | Promise<string | undefined>;
};

const connectionKinds = new Set<string>(DATA_CONNECTION_KINDS);

export function createExternalDataActions(options: ExternalDataActionsOptions) {
  const maxManagedFileBytes = options.maxManagedFileBytes ?? 512 * 1024 * 1024;

  const listConnections = (): DataConnectionRecord[] =>
    options.db
      .prepare("SELECT * FROM data_connections ORDER BY label ASC, id ASC")
      .all()
      .map((row) => dataConnectionFromRow(row as Record<string, unknown>));

  const getConnection = (id: string): DataConnectionRecord | undefined => {
    const row = options.db.prepare("SELECT * FROM data_connections WHERE id = ?").get(id);
    return row ? dataConnectionFromRow(row as Record<string, unknown>) : undefined;
  };

  const validateConnectionUpdate = (id: string, request: UpdateDataConnectionRequest) => {
    options.assertLocalWritable("Update data connection");
    const connection = getConnection(id);
    if (!connection) throw new Error(`Unknown data connection: ${id}`);
    if (connection.kind === "uploads") {
      throw new Error("The Uploads connection is system-owned and cannot be updated.");
    }
    const label = request.label === undefined ? connection.label : request.label.trim();
    if (!label) throw new Error("Data connection label is required.");
    if (label.length > 200) throw new Error("Data connection label exceeds 200 characters.");
    const config = request.config ?? connection.config;
    assertNonSecretConfig(config);
    assertJsonSize(config, "Data connection config", 256 * 1024);
    assertPublicSyncPolicy(request.syncPolicy ?? connection.syncPolicy);
    assertJsonSize(
      request.syncPolicy ?? connection.syncPolicy,
      "Data connection sync policy",
      64 * 1024,
    );
    const connectorHostId = request.connectorHostId?.trim() || connection.connectorHostId;
    if (!connectorHostId) throw new Error("Data connection connector host is required.");
    return { connection, label, config, connectorHostId };
  };

  const assertConnectionDeletable = (id: string): DataConnectionRecord => {
    options.assertLocalWritable("Delete data connection");
    const connection = getConnection(id);
    if (!connection) throw new Error(`Unknown data connection: ${id}`);
    if (connection.kind === "uploads") {
      throw new Error("The Uploads connection is system-owned and cannot be deleted.");
    }
    const referenced = options.db
      .prepare("SELECT count(*) AS count FROM source_items WHERE connection_id = ?")
      .get(id) as { count: number };
    if (Number(referenced.count) > 0) {
      throw new Error(
        "Data connections with source history cannot be deleted; disable it instead.",
      );
    }
    return connection;
  };

  const createConnection = (request: CreateDataConnectionRequest): DataConnectionRecord => {
    options.assertLocalWritable("Create data connection");
    if (!connectionKinds.has(request.kind)) {
      throw new Error(`Unsupported data connection kind: ${request.kind}`);
    }
    if (request.kind === "uploads") {
      throw new Error("The Uploads connection is system-owned and provisioned by the daemon.");
    }
    const label = request.label.trim();
    if (!label) throw new Error("Data connection label is required.");
    if (label.length > 200) throw new Error("Data connection label exceeds 200 characters.");
    const connectorHostId = request.connectorHostId ?? options.hostId;
    const id =
      request.id?.trim() || stableId(`data-connection:${request.kind}:${connectorHostId}:${label}`);
    if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(id)) throw new Error("Invalid data connection id.");
    assertNonSecretConfig(request.config ?? {});
    assertJsonSize(request.config ?? {}, "Data connection config", 256 * 1024);
    assertPublicSyncPolicy(request.syncPolicy ?? {});
    assertJsonSize(request.syncPolicy ?? {}, "Data connection sync policy", 64 * 1024);
    const timestamp = options.now();
    options.db
      .prepare(
        `
        INSERT INTO data_connections (
          id, kind, label, connector_host_id, non_secret_config_json,
          credential_binding_ref, sync_policy_json, status,
          last_checked_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)
      `,
      )
      .run(
        id,
        request.kind,
        label,
        connectorHostId,
        JSON.stringify(request.config ?? {}),
        null,
        JSON.stringify(request.syncPolicy ?? {}),
        timestamp,
        timestamp,
      );
    const created = getConnection(id)!;
    options.recordAudit?.({
      action: "connection.create",
      actorKind: "user",
      connectionId: id,
      targetHostId: connectorHostId,
      outcome: "succeeded",
      detail: { kind: request.kind },
    });
    return created;
  };

  const provisionConnection = (
    connection: DataConnectionRecord,
    canonicalHostId: string,
  ): DataConnectionRecord => {
    options.assertLocalWritable("Provision connector-host data connection");
    if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(connection.id)) {
      throw new Error("Invalid data connection id.");
    }
    if (!connection.label.trim() || connection.label.length > 200) {
      throw new Error("Provisioned data connection label must be between 1 and 200 characters.");
    }
    if (connection.connectorHostId !== options.hostId) {
      throw new Error(
        `Connection provisioning was sent to the wrong host: ${connection.connectorHostId}.`,
      );
    }
    if (!connectionKinds.has(connection.kind)) {
      throw new Error(`Unsupported data connection kind: ${connection.kind}`);
    }
    if (!(new Set(["active", "disabled", "error"]) as Set<string>).has(connection.status)) {
      throw new Error("Invalid provisioned data connection status.");
    }
    assertNonSecretConfig(connection.config);
    assertJsonSize(connection.config, "Data connection config", 256 * 1024);
    assertPublicSyncPolicy(connection.syncPolicy);
    assertJsonSize(connection.syncPolicy, "Data connection sync policy", 64 * 1024);
    if (!canonicalHostId.trim() || canonicalHostId === options.hostId) {
      throw new Error("Connector staging requires a distinct canonical host id.");
    }
    const existing = getConnection(connection.id);
    const existingCanonicalHostId = existing?.syncPolicy._canonicalHostId;
    if (existing && existingCanonicalHostId === undefined) {
      throw new Error(
        `Connection ${connection.id} is locally canonical and cannot become staging data.`,
      );
    }
    if (existingCanonicalHostId !== undefined && existingCanonicalHostId !== canonicalHostId) {
      throw new Error(`Connection ${connection.id} is already staged for another canonical host.`);
    }
    const timestamp = options.now();
    options.db
      .prepare(
        `
        INSERT INTO data_connections (
          id, kind, label, connector_host_id, non_secret_config_json,
          credential_binding_ref, sync_policy_json, status,
          last_checked_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          kind = excluded.kind,
          label = excluded.label,
          connector_host_id = excluded.connector_host_id,
          non_secret_config_json = excluded.non_secret_config_json,
          sync_policy_json = excluded.sync_policy_json,
          status = CASE
            WHEN data_connections.credential_binding_ref IS NOT NULL THEN 'active'
            ELSE excluded.status
          END,
          updated_at = excluded.updated_at
      `,
      )
      .run(
        connection.id,
        connection.kind,
        connection.label,
        connection.connectorHostId,
        JSON.stringify(connection.config),
        JSON.stringify({ ...connection.syncPolicy, _canonicalHostId: canonicalHostId }),
        connection.status,
        timestamp,
        timestamp,
      );
    const provisioned = getConnection(connection.id)!;
    options.recordAudit?.({
      action: "connection.provision",
      connectionId: connection.id,
      sourceHostId: canonicalHostId,
      targetHostId: options.hostId,
      outcome: "succeeded",
      detail: { kind: connection.kind },
    });
    return provisioned;
  };

  const bindConnectionCredential = (id: string, value: string): DataConnectionRecord => {
    options.assertLocalWritable("Bind data connection credential");
    const connection = getConnection(id);
    if (!connection) throw new Error(`Unknown data connection: ${id}`);
    if (connection.connectorHostId !== options.hostId) {
      throw new Error(`Credential must be bound on connector host ${connection.connectorHostId}.`);
    }
    if (!value || Buffer.byteLength(value, "utf8") > 64 * 1024) {
      throw new Error("Data connection credential value must be between 1 byte and 64 KiB.");
    }
    const timestamp = options.now();
    options.db
      .prepare(
        `
        INSERT INTO data_connection_credentials (connection_id, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(connection_id) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
      `,
      )
      .run(id, value, timestamp);
    options.db
      .prepare(
        `
        UPDATE data_connections
        SET credential_binding_ref = 'daemon-local', status = 'active', updated_at = ?
        WHERE id = ?
      `,
      )
      .run(timestamp, id);
    const bound = getConnection(id)!;
    options.recordAudit?.({
      action: "connection.credential-bind",
      actorKind: "user",
      connectionId: id,
      targetHostId: options.hostId,
      outcome: "succeeded",
      policyDecision: "credential stored only on connector daemon",
    });
    return bound;
  };

  const markRemoteCredentialBound = (id: string, connectorHostId: string) => {
    const connection = getConnection(id);
    if (!connection) throw new Error(`Unknown data connection: ${id}`);
    if (connection.connectorHostId !== connectorHostId) {
      throw new Error(`Credential binding host mismatch: ${connectorHostId}`);
    }
    options.db
      .prepare(
        "UPDATE data_connections SET credential_binding_ref = ?, status = 'active', updated_at = ? WHERE id = ?",
      )
      .run(`daemon:${connectorHostId}`, options.now(), id);
    const bound = getConnection(id)!;
    options.recordAudit?.({
      action: "connection.remote-credential-binding-recorded",
      connectionId: id,
      targetHostId: connectorHostId,
      outcome: "succeeded",
      policyDecision: "only daemon binding reference retained on canonical host",
    });
    return bound;
  };

  const updateConnection = (
    id: string,
    request: UpdateDataConnectionRequest,
  ): DataConnectionRecord => {
    const { connection, label, config, connectorHostId } = validateConnectionUpdate(id, request);
    const hostChanged = connectorHostId !== connection.connectorHostId;
    const timestamp = options.now();
    options.db.exec("BEGIN IMMEDIATE");
    try {
      if (hostChanged) {
        options.db
          .prepare("DELETE FROM data_connection_credentials WHERE connection_id = ?")
          .run(id);
      }
      options.db
        .prepare(
          `
          UPDATE data_connections SET
            label = ?, connector_host_id = ?, non_secret_config_json = ?,
            sync_policy_json = ?, status = ?,
            credential_binding_ref = CASE WHEN ? THEN NULL ELSE credential_binding_ref END,
            updated_at = ?
          WHERE id = ?
        `,
        )
        .run(
          label,
          connectorHostId,
          JSON.stringify(config),
          JSON.stringify(request.syncPolicy ?? connection.syncPolicy),
          hostChanged ? "disabled" : (request.status ?? connection.status),
          hostChanged ? 1 : 0,
          timestamp,
          id,
        );
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    const updated = getConnection(id)!;
    options.recordAudit?.({
      action: "connection.update",
      actorKind: "user",
      connectionId: id,
      targetHostId: connectorHostId,
      outcome: "succeeded",
      detail: { hostChanged, status: updated.status },
    });
    return updated;
  };

  const deleteConnection = (id: string): DeleteDataConnectionResponse => {
    const connection = assertConnectionDeletable(id);
    options.db.exec("BEGIN IMMEDIATE");
    try {
      options.db.prepare("DELETE FROM data_connection_credentials WHERE connection_id = ?").run(id);
      options.db.prepare("DELETE FROM data_connections WHERE id = ?").run(id);
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    options.recordAudit?.({
      action: "connection.delete",
      actorKind: "user",
      connectionId: id,
      outcome: "succeeded",
      detail: { kind: connection.kind },
    });
    return { id, deleted: true };
  };

  const deprovisionConnection = (
    id: string,
    canonicalHostId: string,
  ): DeleteDataConnectionResponse => {
    options.assertLocalWritable("Deprovision connector-host data connection");
    const connection = getConnection(id);
    if (!connection) return { id, deleted: true };
    if (connection.connectorHostId !== options.hostId) {
      throw new Error(
        `Connection deprovisioning was sent to the wrong host: ${connection.connectorHostId}.`,
      );
    }
    if (connection.syncPolicy._canonicalHostId !== canonicalHostId) {
      throw new Error("Only the canonical host that provisioned a connection may remove it.");
    }
    const referenced = options.db
      .prepare("SELECT count(*) AS count FROM source_items WHERE connection_id = ?")
      .get(id) as { count: number };
    if (Number(referenced.count) > 0) {
      throw new Error("A connector shadow with staged source history cannot be deprovisioned.");
    }
    options.db.exec("BEGIN IMMEDIATE");
    try {
      options.db.prepare("DELETE FROM data_connection_credentials WHERE connection_id = ?").run(id);
      options.db.prepare("DELETE FROM data_connections WHERE id = ?").run(id);
      options.recordAudit?.({
        action: "connection.deprovision",
        connectionId: id,
        sourceHostId: canonicalHostId,
        targetHostId: options.hostId,
        outcome: "succeeded",
        policyDecision: "worker shadow and daemon-local credential removed",
      });
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    return { id, deleted: true };
  };

  const recordConnectionHealth = (
    id: string,
    result: TestConnectionResponse,
  ): DataConnectionRecord => {
    if (!getConnection(id)) throw new Error(`Unknown data connection: ${id}`);
    const timestamp = options.now();
    options.db
      .prepare(
        "UPDATE data_connections SET status = CASE WHEN status = 'disabled' THEN 'disabled' ELSE ? END, last_checked_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(result.ok ? "active" : "error", timestamp, timestamp, id);
    return getConnection(id)!;
  };

  const validateLocalFileConnection = async (id: string): Promise<TestConnectionResponse> => {
    const connection = getConnection(id);
    if (!connection) throw new Error(`Unknown data connection: ${id}`);
    if (connection.kind !== "local-files") throw new Error(`Connection ${id} is not local files.`);
    if (connection.status === "disabled") throw new Error(`Data connection is disabled: ${id}`);
    if (connection.connectorHostId !== options.hostId) {
      throw new Error(`File validation must run on connector host ${connection.connectorHostId}.`);
    }
    const configuredRoot = connection.config.root;
    if (configuredRoot !== undefined) {
      if (typeof configuredRoot !== "string" || !configuredRoot.trim()) {
        throw new Error("Local file root must be a non-empty path.");
      }
      const root = await realpath(configuredRoot);
      options.assertLocalPathApproved(root, "Validate local file connection");
      if (!(await stat(root)).isDirectory())
        throw new Error(`Local file root is not a directory: ${root}`);
    }
    return {
      ok: true,
      detail: configuredRoot ? "Approved root is reachable." : "Approved-root policy is active.",
    };
  };

  const resolveConnectionCredential = async (id: string): Promise<string | undefined> => {
    const connection = getConnection(id);
    if (!connection) return undefined;
    if (connection.credentialBindingRef?.startsWith("integration-binding:")) {
      return options.resolveCredentialBinding?.(connection, connection.credentialBindingRef);
    }
    const row = options.db
      .prepare("SELECT value FROM data_connection_credentials WHERE connection_id = ?")
      .get(id) as { value?: unknown } | undefined;
    return row?.value === undefined ? undefined : String(row.value);
  };

  const upsertIntegrationConnection = (
    connection: DataConnectionRecord,
    integrationInstanceId: string,
    bindingId: string,
  ): DataConnectionRecord => {
    options.assertLocalWritable("Publish verified integration data connection");
    if (connection.id !== integrationInstanceId) {
      throw new Error("Integration connection id must match its integration instance.");
    }
    if (connection.connectorHostId !== options.hostId) {
      throw new Error("Integration connection must be published on its connector host.");
    }
    if (!connectionKinds.has(connection.kind)) {
      throw new Error(`Integration connection kind is not supported: ${connection.kind}.`);
    }
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bindingId)
    ) {
      throw new Error("Integration connection binding id is invalid.");
    }
    assertNonSecretConfig(connection.config);
    assertJsonSize(connection.config, "Integration connection config", 256 * 1024);
    const existing = getConnection(connection.id);
    if (existing && existing.syncPolicy._integrationInstanceId !== integrationInstanceId) {
      throw new Error("A non-integration data connection already uses this id.");
    }
    const timestamp = options.now();
    options.db
      .prepare(
        `INSERT INTO data_connections (
          id, kind, label, connector_host_id, non_secret_config_json,
          credential_binding_ref, sync_policy_json, status,
          last_checked_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          kind = excluded.kind,
          label = excluded.label,
          connector_host_id = excluded.connector_host_id,
          non_secret_config_json = excluded.non_secret_config_json,
          credential_binding_ref = excluded.credential_binding_ref,
          sync_policy_json = excluded.sync_policy_json,
          status = 'active',
          last_checked_at = excluded.last_checked_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        connection.id,
        connection.kind,
        connection.label,
        connection.connectorHostId,
        JSON.stringify(connection.config),
        `integration-binding:${bindingId}`,
        JSON.stringify({ _integrationInstanceId: integrationInstanceId }),
        timestamp,
        existing?.createdAt ?? timestamp,
        timestamp,
      );
    const published = getConnection(connection.id)!;
    options.recordAudit?.({
      action: "connection.integration-publish",
      actorKind: "system",
      connectionId: published.id,
      targetHostId: published.connectorHostId,
      outcome: "succeeded",
      policyDecision: "host-local integration binding reference",
      detail: { kind: published.kind, integrationInstanceId },
    });
    return published;
  };

  const mirrorRemoteIntegrationConnection = (
    connection: DataConnectionRecord,
  ): DataConnectionRecord => {
    options.assertLocalWritable("Mirror remote integration data connection");
    if (connection.connectorHostId === options.hostId) {
      throw new Error("A remote integration mirror must name another connector host.");
    }
    if (connection.id !== connection.syncPolicy._integrationInstanceId) {
      throw new Error("Remote integration connection identity is invalid.");
    }
    if (!connection.credentialBindingRef?.startsWith("integration-binding:")) {
      throw new Error("Remote integration connection has no verified host-local binding.");
    }
    if (!connectionKinds.has(connection.kind) || connection.kind === "local-files") {
      throw new Error(`Remote integration connection kind is not supported: ${connection.kind}.`);
    }
    assertNonSecretConfig(connection.config);
    assertJsonSize(connection.config, "Remote integration connection config", 256 * 1024);
    const existing = getConnection(connection.id);
    if (existing && existing.syncPolicy._remoteIntegrationInstanceId !== connection.id) {
      throw new Error("A different canonical data connection already uses this id.");
    }
    const timestamp = options.now();
    options.db
      .prepare(
        `INSERT INTO data_connections (
          id, kind, label, connector_host_id, non_secret_config_json,
          credential_binding_ref, sync_policy_json, status,
          last_checked_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          kind = excluded.kind,
          label = excluded.label,
          connector_host_id = excluded.connector_host_id,
          non_secret_config_json = excluded.non_secret_config_json,
          credential_binding_ref = excluded.credential_binding_ref,
          sync_policy_json = excluded.sync_policy_json,
          status = 'active',
          last_checked_at = excluded.last_checked_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        connection.id,
        connection.kind,
        connection.label,
        connection.connectorHostId,
        JSON.stringify(connection.config),
        `daemon:${connection.connectorHostId}`,
        JSON.stringify({ _remoteIntegrationInstanceId: connection.id }),
        timestamp,
        existing?.createdAt ?? timestamp,
        timestamp,
      );
    const mirrored = getConnection(connection.id)!;
    options.recordAudit?.({
      action: "connection.integration-mirror",
      actorKind: "system",
      connectionId: mirrored.id,
      sourceHostId: mirrored.connectorHostId,
      targetHostId: options.hostId,
      outcome: "succeeded",
      policyDecision: "canonical host stores only a remote daemon binding reference",
      detail: { kind: mirrored.kind, integrationInstanceId: connection.id },
    });
    return mirrored;
  };

  const listSourceItems = (connectionId?: string): SourceItemRecord[] => {
    const rows = connectionId
      ? options.db
          .prepare("SELECT * FROM source_items WHERE connection_id = ? ORDER BY last_seen_at DESC")
          .all(connectionId)
      : options.db.prepare("SELECT * FROM source_items ORDER BY last_seen_at DESC").all();
    return rows.map((row) => sourceItemFromRow(row as Record<string, unknown>));
  };

  const getSourceItem = (id: string): SourceItemRecord | undefined => {
    const row = options.db.prepare("SELECT * FROM source_items WHERE id = ?").get(id);
    return row ? sourceItemFromRow(row as Record<string, unknown>) : undefined;
  };

  const getSourceRevision = (id: string): SourceRevisionRecord | undefined => {
    const row = options.db.prepare("SELECT * FROM source_revisions WHERE id = ?").get(id);
    return row ? sourceRevisionFromRow(row as Record<string, unknown>) : undefined;
  };

  const listSourceRevisions = (sourceItemId: string): SourceRevisionRecord[] =>
    options.db
      .prepare("SELECT * FROM source_revisions WHERE source_item_id = ? ORDER BY captured_at DESC")
      .all(sourceItemId)
      .map((row) => sourceRevisionFromRow(row as Record<string, unknown>));

  const listBlobSensitivities = (sha256: string): SourceSensitivity[] => {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Invalid SHA-256 content identifier.");
    const rows = options.db
      .prepare(
        `SELECT DISTINCT sensitivity
         FROM (
           SELECT revision.sensitivity AS sensitivity
           FROM source_revisions revision
           JOIN source_revision_resources source_resource
             ON source_resource.source_revision_id = revision.id
           WHERE source_resource.blob_sha256 = ?
           UNION
           SELECT revision.sensitivity AS sensitivity
           FROM source_revisions revision
           JOIN source_derivations derivation
             ON derivation.source_revision_id = revision.id
           JOIN source_derived_resources derived_resource
             ON derived_resource.source_derivation_id = derivation.id
           WHERE derived_resource.blob_sha256 = ?
           UNION
           SELECT resource.sensitivity AS sensitivity
           FROM context_package_resources resource
           WHERE resource.blob_sha256 = ?
         )
         ORDER BY sensitivity`,
      )
      .all(sha256, sha256, sha256) as Array<{ sensitivity?: unknown }>;
    return rows
      .map((row) => String(row.sensitivity))
      .filter((value): value is SourceSensitivity =>
        ["public", "internal", "confidential", "restricted"].includes(value),
      );
  };

  const releaseStagedSource = (sourceItemId: string) => {
    options.assertLocalWritable("Release staged connector capture");
    const item = getSourceItem(sourceItemId);
    if (!item) return { sourceItemId, released: true as const };
    const connection = getConnection(item.connectionId);
    if (!connection || connection.connectorHostId !== options.hostId) {
      throw new Error("Only the connector host may release a staged capture.");
    }
    if (connection.syncPolicy._canonicalHostId === undefined) {
      throw new Error("A locally canonical source is not staging data.");
    }
    if (
      options.db
        .prepare(
          "SELECT 1 FROM objects WHERE referenced_record_kind = 'source_item' AND referenced_record_id = ?",
        )
        .get(sourceItemId) ||
      options.db
        .prepare("SELECT 1 FROM context_package_resources WHERE source_item_id = ?")
        .get(sourceItemId)
    ) {
      throw new Error("A graph- or package-referenced source is not staging data.");
    }
    const revisions = listSourceRevisions(sourceItemId);
    const hashes = new Set(
      revisions.flatMap((revision) => revision.contentManifest.map((entry) => entry.blobSha256)),
    );
    options.db.exec("BEGIN IMMEDIATE");
    try {
      options.db.prepare("DELETE FROM source_revisions WHERE source_item_id = ?").run(sourceItemId);
      options.db.prepare("DELETE FROM source_search WHERE source_item_id = ?").run(sourceItemId);
      options.db.prepare("DELETE FROM source_items WHERE id = ?").run(sourceItemId);
      for (const sha256 of hashes) {
        options.db
          .prepare(
            `
          INSERT OR REPLACE INTO content_replicas (
            blob_sha256, location_kind, location_id, state,
            last_verified_at, last_accessed_at, evictable, error
          )
          SELECT blob_sha256, 'host', location_id, state,
            last_verified_at, last_accessed_at, 1, error
          FROM content_replicas
          WHERE blob_sha256 = ? AND location_id = ?
        `,
          )
          .run(sha256, options.hostId);
        options.db
          .prepare(
            "DELETE FROM content_replicas WHERE blob_sha256 = ? AND location_kind = 'main' AND location_id = ?",
          )
          .run(sha256, options.hostId);
        options.db
          .prepare("UPDATE content_blobs SET storage_class = 'cache' WHERE sha256 = ?")
          .run(sha256);
      }
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    return { sourceItemId, released: true as const };
  };

  const captureManagedFile = async (
    request: CaptureManagedFileRequest,
  ): Promise<CaptureSourceResponse> => {
    options.assertLocalWritable("Capture managed file");
    const connection = getConnection(request.connectionId);
    if (!connection) throw new Error(`Unknown data connection: ${request.connectionId}`);
    if (connection.kind !== "local-files") {
      throw new Error(`Connection ${connection.id} does not capture local files.`);
    }
    if (connection.connectorHostId !== options.hostId) {
      throw new Error(`File capture must run on connector host ${connection.connectorHostId}.`);
    }
    const sourcePath = await realpath(request.path);
    const assertResolvedPathApproved = async (resolvedPath: string) => {
      options.assertLocalPathApproved(resolvedPath, "Managed file capture");
      if (connection.config.root !== undefined) {
        if (typeof connection.config.root !== "string" || !connection.config.root.trim()) {
          throw new Error("Local file root must be a non-empty path.");
        }
        const connectionRoot = await realpath(connection.config.root);
        const relativePath = relative(connectionRoot, resolvedPath);
        if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
          throw new Error(`File is outside the data connection root: ${resolvedPath}`);
        }
      }
    };
    await assertResolvedPathApproved(sourcePath);
    const capture = await withVerifiedRegularFile({
      sourcePath,
      assertResolvedPathApproved,
      work: async (source, sourceStat, resolvedPath) => {
        if (sourceStat.size > maxManagedFileBytes) {
          throw new Error(`Managed file exceeds ${maxManagedFileBytes} bytes: ${resolvedPath}`);
        }
        const mediaType = mediaTypeForPath(resolvedPath);
        const blob = (await options.contentStore.putOpenedFileWithOutcome(source, mediaType)).blob;
        return { blob, mediaType, sourcePath: resolvedPath, sourceStat };
      },
    });
    const { blob, mediaType, sourcePath: verifiedSourcePath, sourceStat } = capture.result;
    const timestamp = options.now();
    const externalId = verifiedSourcePath;
    const itemId = stableId(`source-item:${connection.id}:${externalId}`);
    const fileName = basename(verifiedSourcePath);
    const manifest = [
      {
        blobSha256: blob.sha256,
        role: "primary" as const,
        mediaType,
        fileName,
        sizeBytes: blob.sizeBytes,
      },
    ];
    const contentHash = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
    const externalRevision = `${sourceStat.size}:${sourceStat.mtimeMs}`;
    const revisionId = stableId(`source-revision:${itemId}:${externalRevision}:${contentHash}`);
    const trustLevel = request.trustLevel ?? "user";
    const sensitivity = request.sensitivity ?? "internal";

    let committed = false;
    options.db.exec("BEGIN IMMEDIATE");
    try {
      options.db
        .prepare(
          `
          INSERT INTO source_items (
            id, connection_id, external_id, external_url, kind, title,
            current_revision_id, state, first_seen_at, last_seen_at, deleted_at
          ) VALUES (?, ?, ?, NULL, ?, ?, ?, 'ready_on_main', ?, ?, NULL)
          ON CONFLICT(connection_id, external_id) DO UPDATE SET
            kind = excluded.kind,
            title = excluded.title,
            current_revision_id = excluded.current_revision_id,
            state = 'ready_on_main',
            last_seen_at = excluded.last_seen_at,
            deleted_at = NULL
        `,
        )
        .run(
          itemId,
          connection.id,
          externalId,
          mediaType.startsWith("image/") ? "image" : "file",
          fileName,
          revisionId,
          timestamp,
          timestamp,
        );
      options.db
        .prepare(
          `
          INSERT OR IGNORE INTO source_revisions (
            id, source_item_id, external_revision, source_updated_at,
            metadata_json, content_manifest_json, content_hash,
            trust_level, sensitivity, captured_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          revisionId,
          itemId,
          externalRevision,
          sourceStat.mtime.toISOString(),
          JSON.stringify({
            sourcePath: verifiedSourcePath,
            fileName,
            mediaType,
            sizeBytes: sourceStat.size,
          }),
          JSON.stringify(manifest),
          contentHash,
          trustLevel,
          sensitivity,
          timestamp,
        );

      let objectId: string | undefined;
      let presentationId: string | undefined;
      if (request.canvasId) {
        const graph = createGraphManager(options.db);
        const existing = graph
          .listObjects()
          .find(
            (object) =>
              object.referencedRecordKind === "source_item" && object.referencedRecordId === itemId,
          );
        objectId = existing?.id ?? stableId(`source-object:${itemId}`);
        const content = {
          type: mediaType.startsWith("image/") ? "image" : "data",
          title: fileName,
          sub: `Managed ${mediaType}`,
          dataMeta: `${blob.sizeBytes} bytes · pinned ${blob.sha256.slice(0, 12)}`,
          glyph: mediaType.startsWith("image/") ? "◫" : "▤",
          glyphColor: "#7aa7e0",
          port: "blue",
        };
        const metadata = {
          sourceItemId: itemId,
          sourceRevisionId: revisionId,
          blobSha256: blob.sha256,
          mediaType,
          trustLevel,
          sensitivity,
          summary: `Managed file ${fileName}`,
        };
        if (existing) {
          graph.updateObject({
            id: existing.id,
            title: fileName,
            content,
            metadata,
            timestamp,
          });
        } else {
          graph.createObject({
            id: objectId,
            kind: "source",
            title: fileName,
            referencedRecordKind: "source_item",
            referencedRecordId: itemId,
            content,
            metadata,
            createdBy: "user",
            timestamp,
          });
        }
        const existingPresentation = graph
          .listPresentations(request.canvasId)
          .find(
            (presentation) =>
              presentation.objectId === objectId && presentation.status === "visible",
          );
        if (existingPresentation) {
          presentationId = existingPresentation.id;
        } else {
          presentationId = stableId(`source-presentation:${request.canvasId}:${objectId}`);
          graph.createPresentation({
            id: presentationId,
            canvasId: request.canvasId,
            objectId,
            kind: "card",
            x: request.position?.x ?? 120,
            y: request.position?.y ?? 120,
            width: 280,
            height: mediaType.startsWith("image/") ? 180 : 128,
            createdBy: "user",
            timestamp,
          });
        }
        touchCanvas(options.db, request.canvasId, timestamp);
      }
      options.db.exec("COMMIT");
      committed = true;
      if (request.canvasId) options.emitCanvasDelta?.(request.canvasId);
      await options.indexRevision?.(itemId, revisionId).catch((error) => {
        console.warn(`Failed to update derived source search index for ${revisionId}:`, error);
      });
      return {
        item: getSourceItem(itemId)!,
        revision: getSourceRevision(revisionId)!,
        blobs: [blob],
        objectId,
        presentationId,
      };
    } catch (error) {
      if (!committed) options.db.exec("ROLLBACK");
      throw error;
    }
  };

  const placeSourceOnCanvas = (
    sourceItemId: string,
    request: PlaceSourceOnCanvasRequest,
  ): PlaceSourceOnCanvasResponse => {
    options.assertLocalWritable("Place external source on canvas");
    const item = getSourceItem(sourceItemId);
    if (!item) throw new Error(`Unknown source item: ${sourceItemId}`);
    if (
      item.deletedAt ||
      (item.state !== "ready_on_main" &&
        item.state !== "ready_on_host" &&
        item.state !== "host_bound" &&
        item.state !== "source_available")
    ) {
      throw new Error(`Source item is not active and cannot be placed: ${sourceItemId}`);
    }
    if (!item.currentRevisionId)
      throw new Error("Capture the source before placing it on a canvas.");
    const revision = getSourceRevision(item.currentRevisionId);
    if (!revision) throw new Error(`Source revision is unavailable: ${item.currentRevisionId}`);
    if (!options.db.prepare("SELECT 1 FROM canvases WHERE id = ?").get(request.canvasId)) {
      throw new Error(`Unknown canvas: ${request.canvasId}`);
    }
    const timestamp = options.now();
    const connection = getConnection(item.connectionId);
    const graph = createGraphManager(options.db);
    const existing = graph
      .listObjects()
      .find(
        (object) =>
          object.referencedRecordKind === "source_item" &&
          object.referencedRecordId === sourceItemId,
      );
    const objectId = existing?.id ?? stableId(`source-object:${sourceItemId}`);
    const content = {
      type: "data",
      kind: "source",
      title: item.title,
      sub: String(revision.metadata.summary ?? item.kind),
      dataMeta: `${revision.contentManifest.length} file${revision.contentManifest.length === 1 ? "" : "s"} · ${item.state}`,
      glyph: item.kind === "image" ? "◫" : "▤",
      glyphColor: "#7aa7e0",
      tool: "source",
      port: "blue",
    };
    const metadata = {
      sourceItemId,
      sourceRevisionId: revision.id,
      sourceKind: item.kind,
      sourceState: item.state,
      connectionId: item.connectionId,
      connectionLabel: connection?.label,
      externalUrl: item.externalUrl,
      contentHash: revision.contentHash,
      trustLevel: revision.trustLevel,
      sensitivity: revision.sensitivity,
      captureMode: revision.metadata.captureMode,
      originAvailability: revision.metadata.availability,
      processingState: item.state,
      capturedAt: revision.capturedAt,
      sourceUpdatedAt: revision.sourceUpdatedAt,
      representationCount: revision.contentManifest.length,
      totalBytes: revision.contentManifest.reduce((sum, entry) => sum + entry.sizeBytes, 0),
      fileName: revision.metadata.fileName,
      mediaType: revision.metadata.mediaType,
      summary: revision.metadata.summary ?? item.title,
    };
    if (existing) {
      graph.updateObject({ id: objectId, title: item.title, content, metadata, timestamp });
    } else {
      graph.createObject({
        id: objectId,
        kind: "source",
        title: item.title,
        referencedRecordKind: "source_item",
        referencedRecordId: sourceItemId,
        content,
        metadata,
        createdBy: "user",
        timestamp,
      });
    }
    const visible = graph
      .listPresentations(request.canvasId)
      .find(
        (presentation) => presentation.objectId === objectId && presentation.status === "visible",
      );
    const presentationId =
      visible?.id ?? stableId(`source-presentation:${request.canvasId}:${objectId}`);
    if (!visible) {
      graph.createPresentation({
        id: presentationId,
        canvasId: request.canvasId,
        objectId,
        kind: "card",
        x: request.position?.x ?? 120,
        y: request.position?.y ?? 120,
        width: 300,
        height: 180,
        createdBy: "user",
        timestamp,
      });
    }
    touchCanvas(options.db, request.canvasId, timestamp);
    options.emitCanvasDelta?.(request.canvasId);
    options.recordAudit?.({
      action: "source.place-on-canvas",
      actorKind: "user",
      sourceItemId,
      sourceRevisionId: revision.id,
      connectionId: item.connectionId,
      outcome: "succeeded",
      detail: { canvasId: request.canvasId, objectId, presentationId },
    });
    return {
      sourceItemId,
      sourceRevisionId: revision.id,
      objectId,
      presentationId,
    };
  };

  const addContextPackageResources = (
    contextPackageId: string,
    request: AddContextPackageResourcesRequest,
  ): ContextPackageResourceRecord[] => {
    options.assertLocalWritable("Attach context package resources");
    if (!options.db.prepare("SELECT 1 FROM context_packages WHERE id = ?").get(contextPackageId)) {
      throw new Error(`Unknown context package: ${contextPackageId}`);
    }
    if (
      options.db
        .prepare("SELECT 1 FROM context_package_resources WHERE context_package_id = ? LIMIT 1")
        .get(contextPackageId)
    ) {
      throw new Error(
        `Context package resources are immutable once persisted: ${contextPackageId}`,
      );
    }
    const sourceItemIds = [...new Set(request.sourceItemIds)];
    if (!sourceItemIds.length) throw new Error("At least one source item is required.");
    const resources: ContextPackageResourceRecord[] = [];
    options.db.exec("BEGIN IMMEDIATE");
    try {
      for (const sourceItemId of sourceItemIds) {
        const item = getSourceItem(sourceItemId);
        if (!item?.currentRevisionId) {
          throw new Error(`Source item has no captured revision: ${sourceItemId}`);
        }
        const revision = getSourceRevision(item.currentRevisionId);
        if (!revision) throw new Error(`Unknown source revision: ${item.currentRevisionId}`);
        for (const entry of revision.contentManifest) {
          const id = stableId(
            `context-resource:${contextPackageId}:${revision.id}:${entry.blobSha256}:${entry.role}`,
          );
          options.db
            .prepare(
              `
              INSERT INTO context_package_resources (
                id, context_package_id, source_item_id, source_revision_id,
                blob_sha256, role, path_hint, required, delivery,
                trust_level, sensitivity, inclusion_reason
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `,
            )
            .run(
              id,
              contextPackageId,
              item.id,
              revision.id,
              entry.blobSha256,
              entry.role,
              entry.fileName,
              request.required === false ? 0 : 1,
              request.delivery ?? "materialized_file",
              revision.trustLevel,
              revision.sensitivity,
              "Explicitly attached source item",
            );
          const row = options.db
            .prepare("SELECT * FROM context_package_resources WHERE id = ?")
            .get(id);
          resources.push(contextPackageResourceFromRow(row as Record<string, unknown>));
        }
      }
      options.db.exec("COMMIT");
      return resources;
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
  };

  return {
    listConnections,
    getConnection,
    createConnection,
    provisionConnection,
    validateConnectionUpdate,
    assertConnectionDeletable,
    updateConnection,
    deleteConnection,
    deprovisionConnection,
    recordConnectionHealth,
    validateLocalFileConnection,
    bindConnectionCredential,
    markRemoteCredentialBound,
    resolveConnectionCredential,
    upsertIntegrationConnection,
    mirrorRemoteIntegrationConnection,
    listSourceItems,
    getSourceItem,
    getSourceRevision,
    listSourceRevisions,
    listBlobSensitivities,
    releaseStagedSource,
    captureManagedFile,
    placeSourceOnCanvas,
    addContextPackageResources,
  };
}

function assertNonSecretConfig(value: unknown, path = "config") {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNonSecretConfig(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (
      /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|connection[_-]?string)/i.test(
        key,
      )
    ) {
      throw new Error(`Secret-like data is not allowed in data connection config: ${path}.${key}`);
    }
    if (typeof child === "string") {
      try {
        const url = new URL(child);
        if (url.username || url.password) {
          throw new Error(`Credentials are not allowed in data connection URLs: ${path}.${key}`);
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Credentials are not allowed")) {
          throw error;
        }
      }
    }
    assertNonSecretConfig(child, `${path}.${key}`);
  }
}

function assertPublicSyncPolicy(policy: Record<string, unknown>) {
  const reserved = Object.keys(policy).find((key) => key.startsWith("_"));
  if (reserved) {
    throw new Error(`Sync policy field ${reserved} is reserved for daemon state.`);
  }
}

function assertJsonSize(value: unknown, label: string, maximum: number) {
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > maximum) {
    throw new Error(`${label} exceeds ${maximum} bytes.`);
  }
}
