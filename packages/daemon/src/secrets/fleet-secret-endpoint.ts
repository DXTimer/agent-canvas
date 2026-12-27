import { join } from "node:path";
import { z } from "zod";
import type { InfisicalConnectionStatus, SecretReference } from "@agent-canvas/shared";
import { secretConnectionNameSchema } from "@agent-canvas/shared/schemas/secret-access";
import { InfisicalHostRuntime, validateSecretReference } from "./infisical-host-runtime";
import { readPrivateJson, withPrivateLock, writePrivateJson } from "./private-state";
import { verifyPayload } from "../auth/signing";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const base = { connection: secretConnectionNameSchema, hostId: id, nonce: z.string().uuid() };
export const fleetSecretRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...base, kind: z.literal("status") }),
  z.strictObject({
    ...base,
    kind: z.literal("enroll"),
    config: z.strictObject({
      siteUrl: z.string().max(2048),
      identityId: id,
      clientId: z.string().min(1).max(512),
      clientSecret: z.string().min(1).max(16384),
      platformProjectId: id.optional(),
      platformEnvironment: id.optional(),
      platformPath: z.string().max(1024).optional(),
      productionProjectIds: z.array(id).max(100),
    }),
  }),
  z.strictObject({
    ...base,
    kind: z.literal("references"),
    projectId: id,
    references: z.array(z.unknown()).max(500),
  }),
  z.strictObject({ ...base, kind: z.literal("revoke"), projectId: id }),
]);
export type FleetSecretRequest = z.infer<typeof fleetSecretRequestSchema>;
export type FleetSecretResponse = { payload: string; signature: string };
const statusSchema = z.strictObject({
  connection: z.string(),
  configured: z.boolean(),
  siteUrl: z.string().optional(),
  identityId: z.string().optional(),
  proxy: z.enum(["stopped", "running"]),
  authentication: z.enum(["setup-required", "not-authenticated", "authenticated", "expired"]),
  secretRefreshIntervalSeconds: z.number(),
  tokenCheckIntervalSeconds: z.number(),
  tokenExpiresAt: z.string().optional(),
  lastFreshReadAt: z.string().optional(),
  lastError: z.string().optional(),
});
export function verifyFleetSecretResponse(
  response: FleetSecretResponse,
  request: Pick<FleetSecretRequest, "nonce" | "hostId" | "connection">,
  publicKey: string,
) {
  if (
    typeof response.payload !== "string" ||
    response.payload.length > 16384 ||
    !verifyPayload(
      publicKey,
      `agent-canvas-secret-receipt-v1\n${response.payload}`,
      response.signature,
    )
  )
    throw new Error("Host did not return an authenticated secret enrollment receipt.");
  let result;
  try {
    result = z
      .strictObject({
        nonce: z.string(),
        hostId: z.string(),
        connection: z.string(),
        status: statusSchema,
        warning: z.string().optional(),
      })
      .parse(JSON.parse(response.payload));
  } catch {
    throw new Error("Invalid host secret status response.");
  }
  if (
    result.nonce !== request.nonce ||
    result.hostId !== request.hostId ||
    result.connection !== request.connection ||
    result.status.connection !== request.connection
  )
    throw new Error("Host secret receipt does not match this request.");
  return result;
}

export function createFleetSecretEndpoint(options: {
  hostId: string;
  runtime: InfisicalHostRuntime;
  signReceipt: (payload: string) => string;
  assertLocalWritable: (action: string) => void;
  onConfigured?: () => Promise<void>;
}) {
  return async (callerHostId: string, raw: FleetSecretRequest): Promise<FleetSecretResponse> => {
    const request = fleetSecretRequestSchema.parse(raw);
    if (request.hostId !== options.hostId)
      throw new Error("Secret enrollment targets a different host.");
    const { runtime } = options;
    let warning: string | undefined;
    if (request.kind !== "status") {
      options.assertLocalWritable("Manage this host's Infisical access");
      await withPrivateLock(runtime.directory, `${request.connection}-fleet-enroll`, async () => {
        const controllerFile = join(runtime.directory, `${request.connection}.controller.json`);
        const controller = await readPrivateJson<{ hostId: string }>(controllerFile);
        if (callerHostId !== options.hostId && controller && controller.hostId !== callerHostId)
          throw new Error(
            "Only the enrolling setup host may change this connection's fleet metadata.",
          );
        if (request.kind === "enroll") {
          const current = await runtime.status(request.connection);
          if (current.configured) {
            const existing = await runtime.connection(request.connection);
            if (!controller || JSON.stringify(existing) !== JSON.stringify(request.config))
              throw new Error("This host connection already exists; enrollment cannot replace it.");
          } else {
            // Record the enrolling controller first; a failed bootstrap write is
            // safely retryable only by the same authenticated host.
            await writePrivateJson(controllerFile, { hostId: callerHostId });
            await runtime.configure(request.connection, request.config);
          }
          await runtime.accessToken(request.connection);
          await options.onConfigured?.();
        } else {
          if (!controller && callerHostId !== options.hostId)
            throw new Error("This connection was not enrolled by a setup host.");
          const file = join(runtime.directory, `${request.connection}.references.json`);
          const projects = (await readPrivateJson<Record<string, SecretReference[]>>(file)) ?? {};
          if (request.kind === "references") {
            const refs = request.references.map(validateSecretReference);
            if (
              refs.some(
                (ref) =>
                  ref.connection !== request.connection || ref.projectId !== request.projectId,
              )
            )
              throw new Error("Shared references must match the granted project and connection.");
            projects[request.projectId] = refs;
          } else delete projects[request.projectId];
          await writePrivateJson(file, projects);
          try {
            await runtime.refresh(request.connection);
          } catch {
            warning =
              "References updated; host refresh failed. Cloud authorization propagation is pending.";
          }
        }
      });
    }
    const status: InfisicalConnectionStatus = await runtime.status(request.connection);
    const payload = JSON.stringify({
      hostId: options.hostId,
      nonce: request.nonce,
      connection: request.connection,
      status,
      ...(warning ? { warning } : {}),
    });
    return {
      payload,
      signature: options.signReceipt(`agent-canvas-secret-receipt-v1\n${payload}`),
    };
  };
}
