import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LibraryMcpActivation, LibrarySnapshotResponse } from "@agent-canvas/shared";
import { createLibraryMcpActions } from "./mcp-actions";
import { discoverCodexMcpFile } from "./mcp-config";
import { importMcpLocationsToRegistry } from "./mcp-registry-import";
import type { McpDefinitionWithRawConfigs } from "./records";

const cleanup: string[] = [];

afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const root = join(tmpdir(), `agent-canvas-mcp-actions-${crypto.randomUUID()}`);
  const projectPath = join(root, "project");
  const configPath = join(projectPath, ".codex", "config.toml");
  mkdirSync(join(projectPath, ".codex"), { recursive: true });
  writeFileSync(
    configPath,
    '[mcp_servers.safe_server]\ncommand = "/usr/bin/true"\nargs = []\nstartup_timeout_sec = 30\nenabled_tools = []\n',
  );
  cleanup.push(root);

  const definitions = new Map<string, McpDefinitionWithRawConfigs>();
  const activations = new Map<string, LibraryMcpActivation>();
  const discover = () => discoverCodexMcpFile(configPath, "project", projectPath);
  const refresh = () =>
    importMcpLocationsToRegistry({
      locations: discover(),
      hostId: "host-a",
      seenAt: "2026-07-16T00:00:00.000Z",
      getDefinition: (id) => definitions.get(id),
      persistDefinition: (definition) => definitions.set(definition.id, definition),
      persistActivation: (activation) => activations.set(activation.id, activation),
    });
  refresh();
  const emptyLibrary: LibrarySnapshotResponse = {
    machines: [],
    managedSkills: [],
    skills: [],
    mcps: [],
    setups: [],
    presets: [],
    plugins: [],
  };
  const actions = createLibraryMcpActions({
    hostId: "host-a",
    registry: {
      getDefinition: (id) => definitions.get(id),
      persistDefinition: (definition) => definitions.set(definition.id, definition),
      listActivations: (definitionId) =>
        [...activations.values()].filter(
          (activation) => !definitionId || activation.definitionId === definitionId,
        ),
      getActivation: (id) => activations.get(id),
      persistActivation: (activation) => activations.set(activation.id, activation),
      deleteDefinition: (id) => definitions.delete(id),
    },
    restartNeededMcpIds: new Set(),
    fleetLibrary: async () => {
      refresh();
      return emptyLibrary;
    },
    discoverLocalMcps: discover,
  });
  const activation = [...activations.values()][0];
  return { actions, activation, activations, configPath, definitions, refresh };
}

describe("Library MCP source removal", () => {
  test("reference-only updates preserve exact harness templates and reject stale or undeclared bindings", async () => {
    const { actions, activation, definitions } = fixture();
    const existing = definitions.get(activation.definitionId)!;
    existing.secretRequirements = [{ id: "token", kind: "header", key: "Authorization" }];
    const original = structuredClone(existing);
    const secretReferences = {
      token: {
        connection: "default",
        projectId: "project-id",
        environment: "dev",
        path: "/",
        key: "API_KEY",
      },
    };
    await actions.updateDefinition(existing.id, {
      kind: "references",
      expectedUpdatedAt: existing.updatedAt,
      secretReferences,
    });
    const next = definitions.get(existing.id)!;
    expect(next.templates).toEqual(original.templates);
    expect(next.rawConfigs).toEqual(original.rawConfigs);
    expect(next.secretReferences).toEqual(secretReferences);
    expect(next.version).not.toBe(original.version);
    await expect(
      actions.updateDefinition(existing.id, {
        kind: "references",
        expectedUpdatedAt: original.updatedAt,
        secretReferences,
      }),
    ).rejects.toThrow("changed");
    await expect(
      actions.updateDefinition(existing.id, {
        kind: "references",
        expectedUpdatedAt: next.updatedAt,
        secretReferences: { undeclared: secretReferences.token },
      }),
    ).rejects.toThrow("declared");
  });
  test("common-field editing retains harness-specific timeouts and tool lists", async () => {
    const { actions, activation, definitions } = fixture();
    await actions.updateDefinition(activation.definitionId, {
      name: "safe_server",
      transport: "stdio",
      command: "/usr/bin/true",
      args: ["updated"],
    });
    const template = definitions.get(activation.definitionId)!.templates!.codex!;
    expect(template).toContain("startup_timeout_sec = 30");
    expect(template).toContain("enabled_tools = []");
    expect(template).toContain('"updated"');
  });
  test("inventory refresh preserves managed auth while tracking native placement changes", async () => {
    const { actions, activation, activations, configPath, definitions, refresh } = fixture();
    const secretReferences = {
      token: {
        connection: "default",
        projectId: "credentials-project",
        environment: "prod",
        path: "/",
        key: "MCP_TOKEN",
      },
    };
    await actions.updateDefinition(activation.definitionId, {
      name: "safe_server",
      transport: "http",
      url: "https://mcp.example.com",
      headers: { Authorization: "Bearer {{agent-canvas-secret:token}}" },
      secretReferences,
    });
    const managed = structuredClone(definitions.get(activation.definitionId)!);
    expect(managed.source).toBe("local");
    expect(managed.templates!.codex).toContain("agent-canvas-secret:token");
    expect(managed.secretReferences).toEqual(secretReferences);
    expect(managed.secretRequirements?.map((item) => item.id)).toEqual(["token"]);

    writeFileSync(
      configPath,
      '[mcp_servers.safe_server]\ncommand = "/usr/bin/false"\nargs = []\nenabled = false\n',
    );
    refresh();
    expect(definitions.get(activation.definitionId)).toEqual(managed);
    expect(activations.get(activation.id)?.enabled).toBe(false);
    expect(activations.get(activation.id)?.command).toBe("/usr/bin/false");
  });

  test("inventory refresh still updates definitions owned by native discovery", () => {
    const { activation, configPath, definitions, refresh } = fixture();
    writeFileSync(configPath, '[mcp_servers.safe_server]\ncommand = "/usr/bin/false"\n');
    refresh();
    expect(definitions.get(activation.definitionId)?.source).toBe("discovered");
    expect(definitions.get(activation.definitionId)?.command).toBe("/usr/bin/false");
  });
  test("removes a semantically exact Codex placement with omitted defaults", async () => {
    const { actions, activation, configPath } = fixture();

    await actions.yank(activation.id, { mode: "remove" });

    expect(readFileSync(configPath, "utf8")).not.toContain("safe_server");
  });

  test("preserves a placement that drifted after import", async () => {
    const { actions, activation, configPath } = fixture();
    writeFileSync(configPath, '[mcp_servers.safe_server]\ncommand = "/usr/bin/false"\nargs = []\n');

    await expect(actions.yank(activation.id, { mode: "remove" })).rejects.toThrow(
      "changed after import",
    );
    expect(readFileSync(configPath, "utf8")).toContain("/usr/bin/false");
  });
});
