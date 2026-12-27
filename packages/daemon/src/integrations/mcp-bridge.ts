import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { IntegrationRouteInventory } from "@agent-canvas/shared";

export function inspectIntegrationMcpBridge(
  command: string,
  executablePath: string,
  version: string,
): IntegrationRouteInventory {
  const realPath = realpathSync(executablePath);
  const metadata = statSync(realPath);
  if (!metadata.isFile() || metadata.size > 256 * 1024 * 1024) {
    throw new Error("Integration MCP bridge executable is invalid.");
  }
  const bytes = readFileSync(realPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  bytes.fill(0);
  return { command, executablePath: realPath, sha256, version };
}

export async function verifyIntegrationMcpEndpoint({
  inventory,
  endpoint,
  expectedVersion,
  expectedToolNames,
}: {
  inventory: IntegrationRouteInventory;
  endpoint: string;
  expectedVersion: string;
  expectedToolNames: readonly string[];
}) {
  const current = inspectIntegrationMcpBridge(
    inventory.command,
    inventory.executablePath,
    expectedVersion,
  );
  if (
    current.executablePath !== inventory.executablePath ||
    current.sha256 !== inventory.sha256 ||
    current.version !== inventory.version
  ) {
    throw new Error("Agent Canvas daemon changed after MCP setup authorization.");
  }
  const parsedEndpoint = new URL(endpoint);
  if (parsedEndpoint.protocol !== "http:" || parsedEndpoint.hostname !== "127.0.0.1") {
    throw new Error("Integration MCP endpoint must use the exact IPv4 loopback host.");
  }
  const transport = new StreamableHTTPClientTransport(parsedEndpoint);
  const client = new Client({ name: "agent-canvas-route-verifier", version: expectedVersion });
  try {
    await withTimeout(client.connect(transport), 10_000);
    const tools = await withTimeout(client.listTools(), 10_000);
    assertExpectedIntegrationMcpTools(
      tools.tools.map((tool) => tool.name),
      expectedToolNames,
    );
  } finally {
    await client.close().catch(() => undefined);
  }
  const after = inspectIntegrationMcpBridge(
    inventory.command,
    inventory.executablePath,
    expectedVersion,
  );
  if (after.sha256 !== inventory.sha256) {
    throw new Error("Agent Canvas daemon changed during MCP verification.");
  }
}

export function assertExpectedIntegrationMcpTools(
  actualToolNames: readonly string[],
  expectedToolNames: readonly string[],
) {
  if (expectedToolNames.length === 0) {
    throw new Error("Integration MCP verification requires an explicit tool contract.");
  }
  const actual = new Set(actualToolNames);
  const missing = [...new Set(expectedToolNames)].filter((name) => !actual.has(name));
  if (missing.length > 0) {
    throw new Error(`Integration MCP endpoint is missing expected tools: ${missing.join(", ")}.`);
  }
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Integration MCP endpoint timed out.")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
