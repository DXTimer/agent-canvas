/**
 * Trust-boundary schemas for `daemon/src/hosts/http-routes.ts` (issue #9 item
 * 5(b) / U14).
 *
 * `/api/pairing/complete` is the one genuinely unauthenticated, non-local
 * endpoint in the whole daemon: `auth/signed-mutations.ts` exempts it from
 * signature verification by design (a brand-new peer has no trust record
 * yet), so it is reachable by any host on the network presenting a valid
 * pairing token. `hostRecordSchema` and `completePairingRequestSchema` are
 * therefore LOOSE (`z.looseObject`): a peer daemon one version ahead or
 * behind must still be able to complete pairing even if its `HostRecord` has
 * gained or dropped an optional field.
 *
 * Every other route here (`registerHost`, `updateHost`, `pairWithHost`,
 * `bootstrapHost`, `updateHostDaemon`, the ad hoc SSH connection test) is
 * issued by the local control UI only — the daemon it targets never
 * originates the call — so those schemas are STRICT.
 */
import { z } from "zod";
import type {
  BootstrapHostRequest,
  CompletePairingRequest,
  HostCapability,
  HostPairing,
  HostRecord,
  HostResources,
  HostTrustSettings,
  PairHostRequest,
  RegisterHostRequest,
  SshAuthRequest,
  UpdateHostDaemonRequest,
  UpdateHostRequest,
} from "../index";
import { RUNTIME_ADAPTERS } from "../runtime";
import { SOURCE_SENSITIVITIES } from "../external-data";

const runtimeAdapterSchema = z.enum(RUNTIME_ADAPTERS);

const hostCapabilitySchema: z.ZodType<HostCapability> = z.looseObject({
  id: z.string(),
  label: z.string(),
  available: z.boolean(),
  detail: z.string().optional(),
  values: z.array(z.string()).optional(),
});

export const hostTrustSettingsSchema: z.ZodType<HostTrustSettings> = z.looseObject({
  publicKey: z.string(),
  pairedAt: z.string(),
  approvedRoots: z.array(z.string()),
  allowedRuntimeAdapters: z.array(runtimeAdapterSchema),
  terminalPermission: z.boolean(),
  readOnly: z.boolean(),
  allowedSourceSensitivities: z.array(z.enum(SOURCE_SENSITIVITIES)),
});

const partialHostTrustSettingsSchema: z.ZodType<Partial<HostTrustSettings>> = z.looseObject({
  publicKey: z.string().optional(),
  pairedAt: z.string().optional(),
  approvedRoots: z.array(z.string()).optional(),
  allowedRuntimeAdapters: z.array(runtimeAdapterSchema).optional(),
  terminalPermission: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  allowedSourceSensitivities: z.array(z.enum(SOURCE_SENSITIVITIES)).optional(),
});

const hostResourcesSchema: z.ZodType<HostResources> = z.looseObject({
  cpuPercent: z.number(),
  memoryPercent: z.number(),
  diskAvailableGb: z.number(),
  activeSessions: z.number(),
  load: z.number(),
  cpuCount: z.number().optional(),
  loadAverage: z.tuple([z.number(), z.number(), z.number()]).optional(),
  memoryTotalBytes: z.number().optional(),
  memoryAvailableBytes: z.number().optional(),
  diskTotalGb: z.number().optional(),
  diskUsedPercent: z.number().optional(),
  daemonRssBytes: z.number().optional(),
  daemonHeapUsedBytes: z.number().optional(),
  uptimeSeconds: z.number().optional(),
});

const hostPairingSchema: z.ZodType<HostPairing> = z.looseObject({
  state: z.enum(["paired", "pairing", "unpaired", "error"]),
  lastSeen: z.string(),
  address: z.string(),
  publicKey: z.string().optional(),
  pairedAt: z.string().optional(),
  approvedRoots: z.array(z.string()).optional(),
  allowedRuntimeAdapters: z.array(runtimeAdapterSchema).optional(),
  terminalPermission: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  allowedSourceSensitivities: z.array(z.enum(SOURCE_SENSITIVITIES)).optional(),
});

const daemonReleaseMetadataSchema = z.looseObject({
  id: z.string(),
  version: z.string(),
  gitSha: z.string(),
  createdAt: z.string(),
  sha256: z.string().optional(),
});

/**
 * LOOSE by construction: a peer one version ahead may report a `status` or
 * `reachableVia` value this daemon does not recognize yet, so those two
 * fields are typed `z.string()` rather than a closed enum — see the module
 * doc comment on why `/api/pairing/complete` cannot reject on that.
 */
export const hostRecordSchema: z.ZodType<HostRecord> = z.looseObject({
  id: z.string(),
  name: z.string(),
  address: z.string(),
  daemonVersion: z.string(),
  capabilities: z.array(hostCapabilitySchema),
  lastSeen: z.string(),
  // `z.string()`, not `z.enum(["online","offline"])` / a closed
  // `reachableVia` enum: a value this daemon's version doesn't recognize yet
  // must still pass at the pairing boundary (module doc comment above).
  status: z.string(),
  reachableVia: z.string().optional(),
  resources: hostResourcesSchema.optional(),
  pairing: hostPairingSchema.optional(),
  release: daemonReleaseMetadataSchema.optional(),
}) as unknown as z.ZodType<HostRecord>;

export const completePairingRequestSchema: z.ZodType<CompletePairingRequest> = z.looseObject({
  token: z.string(),
  host: hostRecordSchema,
  publicKey: z.string(),
  proof: z.string(),
  trust: partialHostTrustSettingsSchema.optional(),
});

const sshAuthRequestSchema: z.ZodType<SshAuthRequest> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("key"), keyPathOrValue: z.string() }),
  z.strictObject({ kind: z.literal("password"), value: z.string() }),
]);

export const registerHostRequestSchema: z.ZodType<RegisterHostRequest> = z.strictObject({
  address: z.string(),
  user: z.string(),
  auth: sshAuthRequestSchema,
  pairingToken: z.string().optional(),
  trust: partialHostTrustSettingsSchema.optional(),
});

export const bootstrapHostRequestSchema: z.ZodType<BootstrapHostRequest> = z.strictObject({
  address: z.string(),
  sshUser: z.string(),
  sshPort: z.number().optional(),
  sshAuth: sshAuthRequestSchema,
  daemonPort: z.number().optional(),
  installDir: z.string().optional(),
  trust: partialHostTrustSettingsSchema.optional(),
});

export const updateHostDaemonRequestSchema: z.ZodType<UpdateHostDaemonRequest> = z.strictObject({
  sshUser: z.string(),
  sshPort: z.number().optional(),
  sshAuth: sshAuthRequestSchema,
  daemonPort: z.number().optional(),
  installDir: z.string().optional(),
  trust: partialHostTrustSettingsSchema.optional(),
});

export const updateHostRequestSchema: z.ZodType<UpdateHostRequest> = z.strictObject({
  address: z.string().optional(),
  trust: partialHostTrustSettingsSchema.optional(),
});

export const pairHostRequestSchema: z.ZodType<PairHostRequest> = z.strictObject({
  token: z.string(),
  trust: partialHostTrustSettingsSchema.optional(),
});
