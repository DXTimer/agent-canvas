import { z } from "zod";

const id = z.string().trim().min(1).max(200);
const timestamp = z.string().datetime({ offset: true });
export const automationScheduleSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("interval"),
      everyMs: z.number().int().min(60_000),
      anchorAt: timestamp.optional(),
    })
    .strict(),
  z.object({ kind: z.literal("once"), at: timestamp }).strict(),
  z.object({ kind: z.literal("daily"), time: z.string(), timezone: id }).strict(),
  z.object({ kind: z.literal("weekdays"), time: z.string(), timezone: id }).strict(),
  z
    .object({
      kind: z.literal("weekly"),
      time: z.string(),
      timezone: id,
      dayOfWeek: z.number().int().min(0).max(6),
    })
    .strict(),
  z
    .object({
      kind: z.literal("cron"),
      expression: z.string().trim().min(1).max(200),
      timezone: id,
    })
    .strict(),
]);
export const automationTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("job"),
      contextId: id,
      projectId: id.optional(),
      providerInstanceId: id,
      providerFingerprint: id.optional(),
      runtimeAdapter: z.enum(["claude-code", "codex-cli"]),
      inputOptions: z
        .object({
          reasoningEffort: id.optional(),
          serviceTier: id.optional(),
          config: z.record(id, z.string().max(2000)).optional(),
          mode: z.enum(["default", "plan"]).optional(),
        })
        .strict()
        .optional(),
      launchOptions: z
        .object({
          model: z.string().trim().min(1).max(200).optional(),
          runtimeMode: z
            .enum(["approval-required", "auto-accept-edits", "auto", "full-access"])
            .optional(),
          bypassPermissions: z.boolean().optional(),
          networkAccess: z.boolean().optional(),
          claudeChrome: z.boolean().optional(),
          libraryOverlay: z
            .object({
              presetId: id.optional(),
              items: z
                .array(
                  z
                    .object({
                      kind: z.enum(["skill", "mcp"]),
                      assetId: id,
                      revision: id.optional(),
                      digest: id.optional(),
                    })
                    .strict(),
                )
                .max(100),
            })
            .strict()
            .optional(),
        })
        .strict()
        .optional(),
      workspace: z.enum(["existing", "worktree"]),
      baseRef: id.optional(),
      cleanup: z.enum(["unchanged", "retain"]).optional(),
    })
    .strict(),
  z
    .object({ kind: z.literal("heartbeat"), sessionId: id, nativeSessionId: id.optional() })
    .strict(),
]);
export const automationInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    prompt: z.string().trim().min(1).max(100_000),
    target: automationTargetSchema,
    schedule: automationScheduleSchema,
    precheck: z
      .object({
        command: z.string().trim().min(1).max(16_000),
        timeoutSeconds: z.number().int().min(1).max(300).optional(),
      })
      .strict()
      .optional(),
    missedRuns: z
      .object({
        policy: z.enum(["skip", "latest"]),
        graceMinutes: z.number().int().min(1).optional(),
      })
      .strict()
      .optional(),
    maxStarts: z.number().int().min(1).max(1_000_000).optional(),
    expiresAt: timestamp.optional(),
    notifications: z.enum(["results", "failures"]).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();
export const automationReportSchema = z
  .object({
    runId: id,
    outcome: z.enum(["no_change", "result", "needs_attention"]),
    summary: z.string().max(16_000).optional(),
    complete: z.boolean().optional(),
  })
  .strict();
