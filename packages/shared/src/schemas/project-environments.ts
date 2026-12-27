import { z } from "zod";

const safeName = (value: string) => !["__proto__", "constructor", "prototype"].includes(value);
const variable = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine(safeName, "Reserved name");
const name = z
  .string()
  .regex(/^[a-zA-Z0-9_-]+$/)
  .max(160)
  .refine(safeName, "Reserved name");
export const environmentReferenceSchema = z.strictObject({
  connection: z.string().max(64),
  projectId: name,
  environment: name,
  path: z.string().max(1024),
  key: z.string().min(1).max(1024),
});
export const projectEnvironmentsSchema = z.strictObject({
  version: z.literal(1),
  environments: z.record(
    name,
    z.strictObject({
      purpose: z.enum(["development", "preview", "staging", "production"]),
      targets: z.record(
        name,
        z.strictObject({
          file: z.string().max(1024).optional(),
          defaults: z.record(variable, z.string()).optional(),
          secrets: z.record(variable, environmentReferenceSchema),
          localOverrides: z.string().max(1024).optional(),
          preview: z.record(variable, variable).optional(),
          inherit: z.array(variable).optional(),
        }),
      ),
    }),
  ),
});
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const environmentEnableSchema = z.strictObject({ revision });
const selection = { environment: name, target: name.optional(), revision };
export const environmentSelectionSchema = z.strictObject(selection);
export const environmentSaveSchema = z.strictObject({
  revision: revision.nullable(),
  specification: projectEnvironmentsSchema,
});
export const environmentRenderSchema = z.strictObject({
  ...selection,
  adopt: z.boolean().optional(),
});
export const environmentRevealSchema = z.strictObject({
  ...selection,
  target: name,
  key: variable,
});
export const environmentMutationSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...selection,
    target: name,
    operator: z.boolean().optional(),
    kind: z.literal("write"),
    key: variable,
    value: z.string().max(65536),
  }),
  z.strictObject({
    ...selection,
    target: name,
    operator: z.boolean().optional(),
    kind: z.literal("import"),
    file: z.string().min(1).max(1024),
    keys: z.array(variable).min(1).max(500),
  }),
]);
