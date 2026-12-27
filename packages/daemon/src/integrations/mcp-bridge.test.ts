import { describe, expect, test } from "bun:test";
import { integrationMcpToolNames } from "./integration-mcp-server";
import { assertExpectedIntegrationMcpTools } from "./mcp-bridge";

describe("integration MCP bridge contract", () => {
  test("uses the exact tool contract registered for each supported provider", () => {
    expect(integrationMcpToolNames("postgresql")).toEqual([
      "query_postgresql",
      "capture_postgresql_query",
    ]);
    expect(integrationMcpToolNames("better-stack")).toEqual([
      "list_better_stack_uptime",
      "capture_better_stack_uptime",
    ]);
  });

  test("accepts provider-specific tools and rejects missing or empty contracts", () => {
    expect(() =>
      assertExpectedIntegrationMcpTools(
        ["list_better_stack_uptime", "capture_better_stack_uptime"],
        integrationMcpToolNames("better-stack"),
      ),
    ).not.toThrow();
    expect(() =>
      assertExpectedIntegrationMcpTools(
        ["query_postgresql"],
        integrationMcpToolNames("better-stack"),
      ),
    ).toThrow("list_better_stack_uptime, capture_better_stack_uptime");
    expect(() => assertExpectedIntegrationMcpTools([], [])).toThrow("explicit tool contract");
    expect(() => integrationMcpToolNames("not-implemented")).toThrow(
      "does not expose an MCP tool contract",
    );
  });
});
