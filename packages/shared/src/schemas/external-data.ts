/**
 * Trust-boundary schemas for the three `x-agent-canvas-host-id`-aware routes
 * in `daemon/src/external-data/http-routes.ts` (issue #9 item 5(b) / U14):
 * `PUT /api/data-connections/:id/provision`, `POST
 * /api/data-connections/:id/deprovision`, and `POST
 * /api/context-packages/:id/prepare-remote`. All three accept a signed
 * caller as well as local control (the handler compares `canonicalHostId` /
 * asserts the source host only when a signed header is present), so all
 * three schemas are LOOSE: a peer daemon one version ahead or behind must
 * still be able to provision a connector or negotiate a remote
 * materialization even if it sends an extra field this daemon doesn't know
 * about yet.
 */
import { z } from "zod";
import type {
  DataConnectionRecord,
  DeprovisionDataConnectionRequest,
  PrepareRemoteMaterializationRequest,
  ProvisionDataConnectionRequest,
} from "../external-data";
import { DATA_CONNECTION_KINDS, SOURCE_SENSITIVITIES, SOURCE_TRUST_LEVELS } from "../external-data";

const dataConnectionRecordSchema: z.ZodType<DataConnectionRecord> = z.looseObject({
  id: z.string(),
  kind: z.enum(DATA_CONNECTION_KINDS),
  label: z.string(),
  connectorHostId: z.string(),
  config: z.record(z.string(), z.unknown()),
  credentialBindingRef: z.string().optional(),
  syncPolicy: z.record(z.string(), z.unknown()),
  status: z.enum(["active", "disabled", "error"]),
  lastCheckedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const provisionDataConnectionRequestSchema: z.ZodType<ProvisionDataConnectionRequest> =
  z.looseObject({
    connection: dataConnectionRecordSchema,
    canonicalHostId: z.string(),
  });

export const deprovisionDataConnectionRequestSchema: z.ZodType<DeprovisionDataConnectionRequest> =
  z.looseObject({
    canonicalHostId: z.string(),
  });

const contextPackageResourceRecordSchema = z.looseObject({
  id: z.string(),
  contextPackageId: z.string(),
  sourceItemId: z.string().optional(),
  sourceRevisionId: z.string().optional(),
  blobSha256: z.string().optional(),
  role: z.enum(["primary", "attachment", "extracted_text", "preview", "data"]),
  pathHint: z.string().optional(),
  required: z.boolean(),
  delivery: z.enum(["inline", "materialized_file", "retrieval", "source_only"]),
  trustLevel: z.enum(SOURCE_TRUST_LEVELS),
  sensitivity: z.enum(SOURCE_SENSITIVITIES),
  inclusionReason: z.string(),
});

export const prepareRemoteMaterializationRequestSchema: z.ZodType<PrepareRemoteMaterializationRequest> =
  z.looseObject({
    hostId: z.string().optional(),
    sessionId: z.string().optional(),
    leaseSeconds: z.number().optional(),
    sourceBaseUrl: z.string(),
    resources: z.array(contextPackageResourceRecordSchema),
    blobPlan: z.array(z.looseObject({ sha256: z.string(), sizeBytes: z.number() })),
    correlationId: z.string(),
  }) as unknown as z.ZodType<PrepareRemoteMaterializationRequest>;
