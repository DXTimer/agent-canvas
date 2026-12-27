import { expect, test } from "bun:test";
import { z } from "zod";
import { automationInputSchema, automationReportSchema } from "./automations";

test("automation tool inputs can be advertised by the real MCP SDK's JSON schema boundary", () => {
  expect(z.toJSONSchema(automationInputSchema).type).toBe("object");
  expect(z.toJSONSchema(automationReportSchema).type).toBe("object");
});
test("invalid provider options and arbitrary definition fields are rejected", () => {
  const input = {
    name: "Check",
    prompt: "Check",
    schedule: { kind: "interval", everyMs: 60_000 },
    target: {
      kind: "job",
      contextId: "c",
      providerInstanceId: "p",
      runtimeAdapter: "codex-cli",
      workspace: "existing",
      launchOptions: { runtimeMode: "invented" },
    },
  };
  expect(automationInputSchema.safeParse(input).success).toBe(false);
  expect(
    automationInputSchema.safeParse({
      ...input,
      target: { kind: "heartbeat", sessionId: "s" },
      hostId: "foreign",
    }).success,
  ).toBe(false);
});
