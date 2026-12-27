import { describe, expect, test } from "bun:test";
import { createMcpSecretResolver, materializeMcpDefinition } from "./mcp-definitions";
import { validateMcpDefinitionRequest } from "./mcp-definition-requests";
import {
  materializeMcpConfig,
  mcpSecretPlaceholder,
  portableizeMcpConfig,
  remapMcpSecretSlots,
  validateMcpSecretReferences,
} from "./mcp-secret-bindings";
import { definitionFromPortableMcpPayload, portableMcpPayload } from "./mcp-portable-payload";
import { pinnedMcpDefinitionDigest } from "./pinned-asset-digest";

const reference = {
  connection: "default",
  projectId: "project",
  environment: "dev",
  path: "/",
  key: "API_KEY",
};

describe("Infisical MCP preparation (unit contracts)", () => {
  test("interpolates multiple named slots once without shell evaluation or recursive secret expansion", () => {
    const a = mcpSecretPlaceholder("api");
    const b = mcpSecretPlaceholder("tenant");
    const template = {
      url: `https://example.test/${b}`,
      headers: { Authorization: `Bearer ${a}`, "X-Tenant": `${b}:${b}` },
      args: [a],
    };
    const value = `$(do-not-run) $& ${b}`;
    const portable = portableizeMcpConfig(template);
    expect(portable.values).toEqual({});
    expect(portable.requirements.map((item) => item.id)).toEqual(["api", "tenant"]);
    expect(materializeMcpConfig(template, { api: value, tenant: "team" })).toEqual({
      url: "https://example.test/team",
      headers: { Authorization: `Bearer ${value}`, "X-Tenant": "team:team" },
      args: [value],
    });
    expect(materializeMcpConfig({ env: { EMPTY: a } }, { api: "" }).env?.EMPTY).toBe("");
    expect(() => materializeMcpConfig(template, { api: "present" })).toThrow("tenant");
  });

  test("remaps embedded slots while preserving public header prefixes", () => {
    const original = portableizeMcpConfig({
      headers: { authorization: `Bearer ${mcpSecretPlaceholder("api")}` },
    });
    const mapped = remapMcpSecretSlots(
      original.template,
      original.requirements,
      {},
      (id) => `claude:${id}`,
    );
    expect(mapped.template.headers?.authorization).toBe(
      `Bearer ${mcpSecretPlaceholder("claude:api")}`,
    );
  });

  test("never passes resolver or bootstrap credentials through explicit MCP env mappings", () => {
    for (const key of [
      "INFISICAL_CLIENT_ID",
      "INFISICAL_CLIENT_SECRET",
      "INFISICAL_TOKEN",
      "INFISICAL_ACCESS_TOKEN",
      "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET",
    ]) {
      expect(() =>
        materializeMcpConfig(
          { command: "provider", env: { [key]: mcpSecretPlaceholder("api") } },
          { api: "synthetic" },
        ),
      ).toThrow("cannot be forwarded");
    }
  });

  test("rejects extra fields, malformed references and inherited-property slots", () => {
    for (const value of [
      { token: "a-value" },
      { ...reference, secretValue: "a-value" },
      { ...reference, path: "/../private" },
      null,
    ]) {
      expect(() => validateMcpSecretReferences({ api: value })).toThrow();
    }
    expect(() =>
      materializeMcpConfig({ command: "{{agent-canvas-secret:constructor}}" }, {}),
    ).toThrow("invalid secret slot");
    expect(() => materializeMcpConfig({ command: "{{agent-canvas-secret:%zz}}" }, {})).toThrow(
      "invalid secret placeholder",
    );
  });

  test("preserves references across portable payloads and pins changes in their digest", () => {
    const definition = validateMcpDefinitionRequest({
      name: "provider",
      transport: "http",
      url: "https://example.test/mcp",
      headers: { Authorization: `Bearer ${mcpSecretPlaceholder("api")}` },
      secretReferences: { api: reference },
    });
    const portable = portableMcpPayload(definition);
    expect(definitionFromPortableMcpPayload(portable).secretReferences).toEqual({ api: reference });
    expect(
      pinnedMcpDefinitionDigest({
        ...definition,
        secretReferences: { api: { ...reference, projectId: "another" } },
      }),
    ).not.toBe(pinnedMcpDefinitionDigest(definition));
    expect(JSON.stringify(portable)).not.toContain("secretBindings");
  });

  test("fetches a scope once per preparation and leaves portable definitions unchanged", async () => {
    let reads = 0;
    const resolve = createMcpSecretResolver({
      list: async () => {
        reads++;
        await Bun.sleep(1);
        return [{ secretKey: "API_KEY", secretValue: "synthetic-unit-canary" }];
      },
    });
    const definition = validateMcpDefinitionRequest({
      name: "provider",
      transport: "http",
      url: "https://example.test/mcp",
      headers: {
        Authorization: `Bearer ${mcpSecretPlaceholder("api")}`,
        "X-Key": mcpSecretPlaceholder("same-source"),
      },
      secretReferences: { api: reference, "same-source": reference },
    });
    const before = JSON.stringify(definition);
    const [claude, codex] = await Promise.all([
      materializeMcpDefinition(definition, "claude", resolve),
      materializeMcpDefinition(definition, "codex", resolve),
    ]);
    expect(reads).toBe(1);
    expect(claude.headers?.Authorization).toBe("Bearer synthetic-unit-canary");
    expect(codex.headers?.Authorization).toBe("Bearer synthetic-unit-canary");
    expect(JSON.stringify(definition)).toBe(before);
    expect(before).not.toContain("synthetic-unit-canary");
    await expect(
      materializeMcpDefinition({ ...definition, secretReferences: {} }, "claude", resolve),
    ).rejects.toThrow("missing Infisical secret references");
  });
});
