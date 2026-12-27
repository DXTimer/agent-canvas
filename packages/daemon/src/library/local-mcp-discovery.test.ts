import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverLocalMcps } from "./local-mcp-discovery";
import { removeClaudeMcpServer, writeClaudeMcpEntry } from "./mcp-config-writes";
import { mcpVariantFromLocation } from "./variant-mappers";
import { importMcpLocationsToRegistry } from "./mcp-registry-import";
import type { McpActivationWithRawConfig } from "./records";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const homeDir = mkdtempSync(join(tmpdir(), "mcp-discovery-"));
  roots.push(homeDir);
  const path = join(homeDir, ".claude.json");
  const config = {
    mcpServers: { posthog: { type: "http", url: "https://example.test/posthog" } },
    projects: {
      "/repo/one": {
        allowedTools: ["Read"],
        mcpServers: { betterstack: { type: "http", url: "https://example.test/one" } },
      },
      "/repo/two": { mcpServers: { betterstack: { command: "server", enabled: false } } },
      "/repo/broken": { mcpServers: { broken: null, invalid: [] } },
    },
  };
  writeFileSync(path, JSON.stringify(config));
  const discover = () =>
    discoverLocalMcps({
      homeDir,
      hostId: "local",
      dataDir: homeDir,
      repoRoot: homeDir,
      deployments: [],
    });
  return { path, config, discover };
}

test("inventory discovers Claude project-local servers even outside registered deployments", () => {
  const { path, discover } = fixture();
  const locations = discover();
  expect(locations.map((item) => item.name)).toEqual(["posthog", "betterstack", "betterstack"]);
  expect(locations[1]).toMatchObject({
    scope: "project",
    path,
    projectPath: "/repo/one",
    transport: "http",
    enabled: true,
  });
  expect(locations[2]).toMatchObject({ projectPath: "/repo/two", enabled: false });
  const variants = locations.map((location) => mcpVariantFromLocation("local", location, "now"));
  expect(new Set(variants.map((item) => item.id)).size).toBe(3);
  const activations: McpActivationWithRawConfig[] = [];
  importMcpLocationsToRegistry({
    locations,
    hostId: "local",
    seenAt: "now",
    getDefinition: () => undefined,
    persistDefinition: () => {},
    persistActivation: (item) => {
      activations.push(item);
    },
  });
  expect(new Set(activations.map((item) => item.id)).size).toBe(3);
});

test("editing and removing a project-local server preserve global and sibling project configs", () => {
  const { path, config, discover } = fixture();
  writeClaudeMcpEntry(path, "betterstack", { command: "updated", enabled: false }, "/repo/one");
  expect(discover().find((item) => item.projectPath === "/repo/one")?.config.command).toBe(
    "updated",
  );
  let saved = JSON.parse(readFileSync(path, "utf8"));
  expect(saved.mcpServers).toEqual(config.mcpServers);
  expect(saved.projects["/repo/two"]).toEqual(config.projects["/repo/two"]);
  expect(saved.projects["/repo/one"].allowedTools).toEqual(["Read"]);
  expect(removeClaudeMcpServer(path, "betterstack", "/repo/one")).toBe(true);
  saved = JSON.parse(readFileSync(path, "utf8"));
  expect(saved.projects["/repo/one"].mcpServers).toEqual({});
  expect(saved.projects["/repo/two"]).toEqual(config.projects["/repo/two"]);
  expect(saved.mcpServers).toEqual(config.mcpServers);
});
