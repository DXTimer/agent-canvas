import { z } from "zod";
import type { ApproveSecretAccessRequest, SecretAccessOperation } from "../secret-environments";

export const secretConnectionNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const common = { connection: secretConnectionNameSchema, hostId: id };
const reference = z.strictObject({
  connection: secretConnectionNameSchema,
  projectId: id,
  environment: id,
  path: z.string().max(1024),
  key: z.string().min(1).max(1024),
});
export const secretAccessOperationSchema: z.ZodType<SecretAccessOperation> = z.discriminatedUnion(
  "kind",
  [
    z.strictObject({ ...common, kind: z.literal("enroll"), reuseIdentityId: id.optional() }),
    z.strictObject({
      ...common,
      kind: z.literal("grant"),
      projectId: id,
      role: z.enum(["viewer", "member"]),
      references: z.array(reference).max(500),
    }),
    z.strictObject({ ...common, kind: z.literal("revoke"), projectId: id }),
  ],
);
export const approveSecretAccessSchema: z.ZodType<ApproveSecretAccessRequest> = z.strictObject({
  challengeId: z.string().max(160),
  presenceResponse: z.unknown(),
  actionDigest: z.string().regex(/^[a-f0-9]{64}$/i),
  payloadDigest: z.string().regex(/^[a-f0-9]{64}$/i),
  payloadSalt: z.string().regex(/^[a-f0-9]{64}$/i),
});
