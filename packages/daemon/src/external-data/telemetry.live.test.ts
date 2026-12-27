import { expect, test } from "bun:test";
import type { DataConnectionRecord } from "@agent-canvas/shared";
import { runBetterStackQuery, runPostHogQuery } from "./telemetry";

const posthogToken = process.env.AGENT_CANVAS_POSTHOG_TOKEN;
const posthogProject = process.env.AGENT_CANVAS_POSTHOG_PROJECT_ID;
const betterEndpoint = process.env.AGENT_CANVAS_BETTER_STACK_SQL_ENDPOINT;
const betterUsername = process.env.AGENT_CANVAS_BETTER_STACK_SQL_USERNAME;
const betterPassword = process.env.AGENT_CANVAS_BETTER_STACK_SQL_PASSWORD;

const connection = (
  kind: "posthog" | "better-stack",
  config: Record<string, unknown>,
): DataConnectionRecord => ({
  id: `live-${kind}`,
  kind,
  label: kind,
  connectorHostId: "main",
  config,
  syncPolicy: {},
  status: "active",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

test.skipIf(!posthogToken || !posthogProject)("queries the actual PostHog API", async () => {
  const result = await runPostHogQuery(
    connection("posthog", {
      baseUrl: process.env.AGENT_CANVAS_POSTHOG_BASE_URL ?? "https://us.posthog.com",
      projectId: posthogProject,
    }),
    posthogToken!,
    "SELECT 1 AS value",
    { rowLimit: 2, byteLimit: 1024 * 1024, timeoutMs: 30_000 },
  );
  expect(result.rows.length).toBeGreaterThan(0);
});

test.skipIf(!betterEndpoint || !betterUsername || !betterPassword)(
  "queries the actual Better Stack SQL API",
  async () => {
    const result = await runBetterStackQuery(
      connection("better-stack", { endpoint: betterEndpoint, username: betterUsername }),
      betterPassword!,
      "SELECT 1 AS value",
      { rowLimit: 2, byteLimit: 1024 * 1024, timeoutMs: 30_000 },
    );
    expect(result.rows.length).toBeGreaterThan(0);
  },
);
