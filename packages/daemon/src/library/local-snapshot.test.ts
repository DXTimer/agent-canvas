import { describe, expect, test } from "bun:test";
import { buildLocalLibrarySnapshot } from "./local-snapshot";
import type { McpDefinitionWithRawConfigs } from "./records";

describe("local library snapshot", () => {
  test("keeps a managed skill visible after its last harness placement is removed", () => {
    const snapshot = buildLocalLibrarySnapshot({
      localHost: {
        id: "host-a",
        name: "Host A",
        address: "http://127.0.0.1",
        daemonVersion: "test",
        capabilities: [],
        lastSeen: "2026-07-16T00:00:00.000Z",
        status: "online",
      },
      discoveredSkills: [],
      currentVariants: [],
      translationLinks: [],
      translations: [],
      definitions: [],
      activations: [],
      currentMcpVariants: [],
      restartNeededMcpIds: new Set(),
      managedSkills: [
        {
          id: "managed-review",
          skillId: "review",
          name: "review",
          desc: "Review skill",
          revision: "revision-1",
          files: ["SKILL.md"],
          ownerHostId: "host-a",
          sourceVariantIds: ["old-placement"],
          createdAt: "2026-07-16T00:00:00.000Z",
          updatedAt: "2026-07-16T00:00:00.000Z",
        },
      ],
      setups: [],
      presets: [],
    });
    expect(snapshot.skills).toHaveLength(1);
    expect(snapshot.skills[0]).toMatchObject({
      catalogId: "skill-content:review:revision-1",
      id: "review",
      variants: [],
      harnesses: [],
    });
  });

  test("never serializes private raw MCP configs", () => {
    const definition = {
      id: "private-mcp",
      name: "private-mcp",
      desc: "Private MCP",
      transport: "stdio",
      source: "discovered",
      repo: null,
      version: "abc123",
      command: "private-mcp",
      args: ["--apiKey", "argument-secret"],
      url: "https://example.test/mcp?accessToken=url-secret",
      env: ["TOKEN"],
      headers: [],
      discoveredFrom: ["claude:test"],
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt: "2026-07-16T00:00:00.000Z",
      rawConfigs: { claude: '{"env":{"TOKEN":"must-not-leak"}}' },
      templates: {
        claude: '{"env":{"TOKEN":"must-not-leak"}}',
        codex:
          '[mcp_servers.private-mcp]\ncommand = "private-mcp"\n[mcp_servers.private-mcp.env]\nTOKEN = "{{agent-canvas-secret:env%3ATOKEN}}"\n',
      },
      secretRequirements: [{ id: "env:TOKEN", kind: "env", key: "TOKEN" }],
      secretReferences: {},
    } satisfies McpDefinitionWithRawConfigs;

    const snapshot = buildLocalLibrarySnapshot({
      localHost: {
        id: "host-a",
        name: "Host A",
        address: "http://127.0.0.1",
        daemonVersion: "test",
        capabilities: [],
        lastSeen: "2026-07-16T00:00:00.000Z",
        status: "online",
      },
      discoveredSkills: [],
      currentVariants: [],
      translationLinks: [],
      translations: [],
      definitions: [definition],
      activations: [
        {
          id: "activation",
          definitionId: definition.id,
          name: definition.name,
          harness: "claude",
          scope: "global",
          hostId: "host-a",
          path: "/tmp/.claude.json",
          transport: "stdio",
          enabled: true,
          status: "active",
          hash: "hash",
          env: ["TOKEN"],
          headers: [],
          command: "private-mcp",
          args: ["--apiKey", "activation-argument-secret"],
          url: "https://example.test/mcp?accessToken=activation-url-secret",
          rawConfig: '{"env":{"TOKEN":"must-not-leak"}}',
          createdAt: "2026-07-16T00:00:00.000Z",
          lastSeenAt: "2026-07-16T00:00:00.000Z",
        },
      ],
      currentMcpVariants: [
        {
          id: "variant",
          mcpId: definition.id,
          name: definition.name,
          harness: "claude",
          scope: "global",
          hostId: "host-a",
          path: "/tmp/.claude.json",
          transport: "stdio",
          version: "abc123",
          hash: "abc123",
          env: ["TOKEN"],
          command: "private-mcp",
          args: ["--clientSecret", "variant-argument-secret"],
          url: "https://example.test/mcp?apiKey=variant-url-secret",
          createdAt: "2026-07-16T00:00:00.000Z",
          lastSeenAt: "2026-07-16T00:00:00.000Z",
        },
      ],
      restartNeededMcpIds: new Set(),
      managedSkills: [],
      setups: [],
      presets: [],
    });

    expect(snapshot.mcps[0].definition).not.toHaveProperty("rawConfigs");
    expect(snapshot.mcps[0].definition.templates).toEqual({ codex: definition.templates.codex });
    expect(snapshot.mcps[0].activations[0]).not.toHaveProperty("rawConfig");
    expect(JSON.stringify(snapshot)).not.toContain("must-not-leak");
    expect(JSON.stringify(snapshot)).not.toContain("argument-secret");
    expect(JSON.stringify(snapshot)).not.toContain("url-secret");
    expect(JSON.stringify(snapshot)).not.toContain("activation-argument-secret");
    expect(JSON.stringify(snapshot)).not.toContain("activation-url-secret");
    expect(JSON.stringify(snapshot)).not.toContain("variant-argument-secret");
    expect(JSON.stringify(snapshot)).not.toContain("variant-url-secret");
  });
});
