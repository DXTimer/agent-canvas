import { expect, test } from "bun:test";
import { mcpApprovalChoices, mcpApprovalResponse } from "./codex-mcp-elicitation";
import { buildApprovalResult } from "./codex-notification-mappers";
test("MCP advertised persistence maps required native policy fields without inventing answers", () => {
  const params = {
    mode: "form",
    _meta: { codex_approval_kind: "mcp_tool_call" },
    requestedSchema: {
      type: "object",
      required: ["policy"],
      properties: {
        policy: { type: "string", enum: ["allow_once", "allow_session", "allow_always"] },
      },
    },
  };
  expect(mcpApprovalChoices(params).map((choice) => choice.id)).toEqual([
    "always",
    "session",
    "once",
    "deny",
    "cancel",
  ]);
  expect(mcpApprovalResponse(params, "session")).toEqual({
    action: "accept",
    content: { policy: "allow_session" },
    _meta: { persist: "session" },
  });
  expect(buildApprovalResult("mcpServer/elicitation/request", "deny", params, "cancel")).toEqual({
    action: "cancel",
    content: null,
    _meta: null,
  });
  expect(
    mcpApprovalChoices({
      mode: "form",
      requestedSchema: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" } },
      },
    }).every((choice) => choice.decision === "deny"),
  ).toBe(true);
  expect(mcpApprovalResponse({ mode: "url" }, "once").action).toBe("decline");
  expect(
    mcpApprovalResponse({ mode: "form", requestedSchema: { properties: { nested: null } } }, "once")
      .action,
  ).toBe("decline");
});
