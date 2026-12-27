import { describe, expect, test } from "bun:test";
import { codexMcpBlock } from "./codex-mcp-toml";

describe("Codex MCP TOML", () => {
  test("omits stdio-only fields from a Streamable HTTP server", () => {
    const block = codexMcpBlock("provider", {
      url: "http://127.0.0.1:4127/mcp/provider",
      type: "http",
      command: "ignored-bridge",
      args: [],
      env: {},
      headers: { authorization: "Bearer ephemeral" },
    });

    expect(block).toContain('url = "http://127.0.0.1:4127/mcp/provider"');
    expect(block).toContain('authorization = "Bearer ephemeral"');
    expect(block).not.toContain("command =");
    expect(block).not.toContain("args =");
    expect(block).not.toContain('[mcp_servers."provider".env]');
    expect(block).not.toContain("type =");
  });

  test("retains stdio command, arguments, and environment", () => {
    const block = codexMcpBlock("local", {
      command: "/usr/bin/local-mcp",
      args: ["serve"],
      env: { MODE: "readonly" },
    });

    expect(block).toContain('command = "/usr/bin/local-mcp"');
    expect(block).toContain('args = ["serve"]');
    expect(block).toContain('[mcp_servers."local".env]');
    expect(block).toContain('MODE = "readonly"');
  });
});
