import { z } from "zod";
const scope = {
  hostId: z.string().min(1).max(512).optional(),
  contextId: z.string().min(1).max(512).optional(),
};
export const workQuerySchema = z
  .object({
    ...scope,
    kind: z.enum(["session", "launch"]).optional(),
    needsAttention: z.boolean().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).max(768).optional(),
  })
  .strict();
export const workReportQueryShape = {
  reportId: z.string().min(1).max(512).optional(),
  reportOffset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  reportLimit: z.coerce.number().int().min(64).max(8000).optional(),
};
export const workInspectQuerySchema = z
  .object({
    ...scope,
    ...workReportQueryShape,
    id: z
      .string()
      .min(1)
      .max(512)
      .regex(/^(session|launch):.+$/),
  })
  .strict()
  .refine(
    (query) =>
      query.reportId !== undefined ||
      (query.reportOffset === undefined && query.reportLimit === undefined),
    { message: "Report pagination requires a reportId." },
  );
