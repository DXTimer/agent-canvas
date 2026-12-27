#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const EXPECTED_CHALLENGE = "workflow-mcp-pin-v1";
const ACCEPTANCE_MARKER = `MCP_WORKFLOW_ACCEPTED:${EXPECTED_CHALLENGE}`;
const invocationLogPath = process.argv[2];

if (!invocationLogPath) throw new Error("An invocation log path is required.");

const server = new Server(
  { name: "workflow-managed-mcp-acceptance", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "read_workflow_acceptance_marker",
      description: "Return the deterministic marker for pinned workflow MCP acceptance.",
      inputSchema: {
        type: "object",
        properties: { challenge: { type: "string", const: EXPECTED_CHALLENGE } },
        required: ["challenge"],
        additionalProperties: false,
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== "read_workflow_acceptance_marker") {
    throw new Error(`Unknown tool: ${request.params.name}`);
  }
  const challenge = request.params.arguments?.challenge;
  if (challenge !== EXPECTED_CHALLENGE) {
    throw new Error(`Unexpected challenge: ${String(challenge)}`);
  }
  appendFileSync(
    invocationLogPath,
    `${JSON.stringify({
      protocol: "mcp",
      server: "workflow-managed-mcp-acceptance",
      tool: request.params.name,
      challenge,
      result: ACCEPTANCE_MARKER,
    })}\n`,
  );
  return { content: [{ type: "text", text: ACCEPTANCE_MARKER }] };
});

await server.connect(new StdioServerTransport());
