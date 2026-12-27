import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { definitionFromPortableMcpPayload, portableMcpPayload } from "./mcp-portable-payload";
import { activationConfigForDefinition } from "./mcp-definitions";
import { importMcpLocationsToRegistry } from "./mcp-registry-import";
import type { McpDefinitionWithRawConfigs } from "./records";
import {
  assertPortableMcpConfig,
  materializeMcpConfig,
  portableizeMcpConfig,
} from "./mcp-secret-bindings";
import { migrateMcpDefinitionSecrets } from "./mcp-secret-migration";
import { validateMcpDefinitionRequest } from "./mcp-definition-requests";

describe("portable MCP secrets", () => {
  test("rejects literal credentials from the generic definition surface", () => {
    expect(() =>
      validateMcpDefinitionRequest({
        name: "unsafe",
        transport: "http",
        url: "https://example.test/mcp",
        headers: { authorization: "Bearer copied-secret" },
      }),
    ).toThrow("Infisical secret references");
  });

  test("extracts direct and conventionally sensitive values into named local slots", () => {
    const portable = portableizeMcpConfig({
      command: "npx",
      args: ["-y", "@example/mcp", "--api-token", "argument-secret"],
      url: "https://example.test/mcp?api_key=url-secret",
      env: { API_TOKEN: "env-secret" },
      headers: { Authorization: "Bearer header-secret" },
      apiKey: "compact-api-key",
      oauth: {
        client_secret: "nested-secret",
        clientSecret: "camel-client-secret",
        accessToken: "camel-access-token",
        token_env_var: "TOKEN_FROM_PROCESS",
        accessTokenEnvVar: "ACCESS_TOKEN_FROM_PROCESS",
      },
    });

    expect(JSON.stringify(portable.template)).not.toContain("env-secret");
    expect(JSON.stringify(portable.template)).not.toContain("header-secret");
    expect(JSON.stringify(portable.template)).not.toContain("nested-secret");
    expect(JSON.stringify(portable.template)).not.toContain("argument-secret");
    expect(JSON.stringify(portable.template)).not.toContain("url-secret");
    expect(JSON.stringify(portable.template)).not.toContain("compact-api-key");
    expect(JSON.stringify(portable.template)).not.toContain("camel-client-secret");
    expect(JSON.stringify(portable.template)).not.toContain("camel-access-token");
    expect(portable.requirements.map((item) => item.id)).toEqual([
      "config:apiKey",
      "config:args.3",
      "config:oauth.accessToken",
      "config:oauth.client_secret",
      "config:oauth.clientSecret",
      "config:url",
      "env:API_TOKEN",
      "header:Authorization",
    ]);
    expect(() => materializeMcpConfig(portable.template, {})).toThrow(
      "missing Infisical secret references or values",
    );
    expect(materializeMcpConfig(portable.template, portable.values)).toMatchObject({
      args: ["-y", "@example/mcp", "--api-token", "argument-secret"],
      url: "https://example.test/mcp?api_key=url-secret",
      env: { API_TOKEN: "env-secret" },
      headers: { Authorization: "Bearer header-secret" },
      apiKey: "compact-api-key",
      oauth: {
        client_secret: "nested-secret",
        clientSecret: "camel-client-secret",
        accessToken: "camel-access-token",
        token_env_var: "TOKEN_FROM_PROCESS",
        accessTokenEnvVar: "ACCESS_TOKEN_FROM_PROCESS",
      },
    });
  });

  test("extracts credentials passed through stdio HTTP header flags", () => {
    for (const args of [
      ["--header", "Authorization: Bearer header-secret"],
      ["-H", "X-Api-Key: header-secret"],
      ["--header=Authorization: Bearer header-secret"],
      ["-HAuthorization: Bearer header-secret"],
    ]) {
      const portable = portableizeMcpConfig({ command: "mcp-proxy", args });
      expect(JSON.stringify(portable.template)).not.toContain("header-secret");
      expect(Object.values(portable.values)).toContain(args.at(-1)!);
      expect(() => assertPortableMcpConfig({ command: "mcp-proxy", args })).toThrow(
        "literal secret",
      );
    }
  });

  test("migrates legacy definition blobs and purges unsafe SQLite duplicates", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    db.prepare(
      `
      INSERT INTO library_mcp_definitions (
        id, name, desc, transport, source, version, args_json, env_json, headers_json,
        raw_configs_json, discovered_from_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      "legacy",
      "legacy",
      "Legacy",
      "stdio",
      "discovered",
      "v1",
      "[]",
      '["TOKEN"]',
      "[]",
      JSON.stringify({ claude: '{"command":"legacy","env":{"TOKEN":"must-stay-local"}}' }),
      "[]",
      "2026-07-16T00:00:00.000Z",
      "2026-07-16T00:00:00.000Z",
    );

    migrateMcpDefinitionSecrets(db);

    const definition = db
      .prepare("SELECT raw_configs_json, secret_requirements_json FROM library_mcp_definitions")
      .get() as Record<string, string>;
    expect(definition.raw_configs_json).not.toContain("must-stay-local");
    expect(definition.secret_requirements_json).toContain("claude:env:TOKEN");
    expect(db.prepare("SELECT COUNT(*) AS count FROM library_mcp_secret_bindings").get()).toEqual({
      count: 0,
    });
  });

  test("keeps same-name legacy credentials separate for each harness", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    db.prepare(
      `
      INSERT INTO library_mcp_definitions (
        id, name, desc, transport, source, version, args_json, env_json, headers_json,
        raw_configs_json, discovered_from_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      "dual-legacy",
      "dual-legacy",
      "Dual legacy",
      "stdio",
      "discovered",
      "v1",
      "[]",
      '["TOKEN"]',
      "[]",
      JSON.stringify({
        claude: '{"command":"dual","env":{"TOKEN":"claude-value"}}',
        codex: '[mcp_servers.dual]\ncommand = "dual"\nenv = { TOKEN = "codex-value" }',
      }),
      "[]",
      "2026-07-16T00:00:00.000Z",
      "2026-07-16T00:00:00.000Z",
    );

    migrateMcpDefinitionSecrets(db);

    const rows = db
      .prepare("SELECT slot_id, value FROM library_mcp_secret_bindings ORDER BY slot_id")
      .all() as Array<{ slot_id: string; value: string }>;
    expect(rows).toEqual([]);
    const stored = db
      .prepare("SELECT raw_configs_json FROM library_mcp_definitions WHERE id = 'dual-legacy'")
      .get() as { raw_configs_json: string };
    expect(stored.raw_configs_json).not.toContain("claude-value");
    expect(stored.raw_configs_json).not.toContain("codex-value");
  });

  test("rolls back all sanitization when a definition update fails", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    db.prepare(
      `
      INSERT INTO library_mcp_definitions (
        id, name, desc, transport, source, version, args_json, env_json, headers_json,
        raw_configs_json, discovered_from_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      "atomic-legacy",
      "atomic-legacy",
      "Atomic legacy",
      "stdio",
      "discovered",
      "v1",
      "[]",
      '["TOKEN"]',
      "[]",
      JSON.stringify({ claude: '{"command":"atomic","env":{"TOKEN":"survives"}}' }),
      "[]",
      "2026-07-16T00:00:00.000Z",
      "2026-07-16T00:00:00.000Z",
    );
    db.exec(`
      CREATE TRIGGER reject_mcp_sanitization
      BEFORE UPDATE ON library_mcp_definitions
      BEGIN
        SELECT RAISE(ABORT, 'sanitization failed');
      END;
    `);

    expect(() => migrateMcpDefinitionSecrets(db)).toThrow("sanitization failed");

    const stored = db
      .prepare("SELECT raw_configs_json FROM library_mcp_definitions WHERE id = 'atomic-legacy'")
      .get() as { raw_configs_json: string };
    expect(stored.raw_configs_json).toContain("survives");
    expect(db.prepare("SELECT COUNT(*) AS count FROM library_mcp_secret_bindings").get()).toEqual({
      count: 0,
    });
  });

  test("redacts credential-bearing summary fields in portable payloads", () => {
    const payload = portableMcpPayload({
      id: "summary",
      name: "summary",
      desc: "Summary",
      transport: "http",
      source: "local",
      repo: null,
      version: "v1",
      args: ["--apiKey", "argument-secret"],
      url: "https://example.test/mcp?accessToken=url-secret",
      env: [],
      headers: [],
      templates: {
        claude:
          '{"type":"http","url":"{{agent-canvas-secret:config%3Aurl}}","args":["--apiKey","{{agent-canvas-secret:config%3Aargs.1}}"]}',
      },
      secretRequirements: [
        { id: "config:args.1", kind: "config", key: "args.1" },
        { id: "config:url", kind: "config", key: "url" },
      ],
      discoveredFrom: [],
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt: "2026-07-16T00:00:00.000Z",
    });

    expect(JSON.stringify(payload)).not.toContain("argument-secret");
    expect(JSON.stringify(payload)).not.toContain("url-secret");
  });

  test("rejects a supposedly portable payload containing a literal credential", () => {
    expect(() =>
      definitionFromPortableMcpPayload({
        definition: {
          id: "unsafe",
          name: "unsafe",
          desc: "Unsafe",
          transport: "stdio",
          source: "local",
          repo: null,
          version: "v1",
          command: "unsafe",
          args: [],
          env: ["TOKEN"],
          headers: [],
          templates: { claude: '{"command":"unsafe","env":{"TOKEN":"leak"}}' },
          secretRequirements: [],
          discoveredFrom: [],
          createdAt: "2026-07-16T00:00:00.000Z",
          updatedAt: "2026-07-16T00:00:00.000Z",
        },
      }),
    ).toThrow("literal secret values");
  });

  test("keeps distinct missing slots but never copies discovered harness credentials", () => {
    const definitions = new Map<string, McpDefinitionWithRawConfigs>();
    importMcpLocationsToRegistry({
      locations: [
        {
          harness: "claude",
          scope: "global",
          path: "/tmp/.claude.json",
          name: "dual",
          transport: "stdio",
          env: ["TOKEN"],
          headers: [],
          enabled: true,
          rawConfig: '{"command":"dual","env":{"TOKEN":"claude-value"}}',
          config: { command: "dual", env: { TOKEN: "claude-value" } },
          sha: "claude-sha",
        },
        {
          harness: "codex",
          scope: "global",
          path: "/tmp/config.toml",
          name: "dual",
          transport: "stdio",
          env: ["TOKEN"],
          headers: [],
          enabled: true,
          rawConfig: '[mcp_servers.dual]\ncommand = "dual"\nenv = { TOKEN = "codex-value" }',
          config: { command: "dual", env: { TOKEN: "codex-value" } },
          sha: "codex-sha",
        },
      ],
      hostId: "host-a",
      seenAt: "2026-07-16T00:00:00.000Z",
      getDefinition: (id) => definitions.get(id),
      persistDefinition: (definition) => definitions.set(definition.id, definition),
      persistActivation: () => undefined,
    });

    const definition = definitions.get("dual")!;
    expect(definition.secretRequirements?.map((item) => item.id)).toEqual([
      "claude:env:TOKEN",
      "codex:env:TOKEN",
    ]);
    expect(JSON.stringify(definition)).not.toContain("claude-value");
    expect(JSON.stringify(definition)).not.toContain("codex-value");
    expect(JSON.stringify(activationConfigForDefinition(definition, "claude", true))).toContain(
      "agent-canvas-secret:",
    );
  });
});
