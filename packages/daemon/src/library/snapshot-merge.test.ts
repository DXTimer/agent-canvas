import { describe, expect, test } from "bun:test";
import type { LibraryMcp, LibrarySkill, LibrarySnapshotResponse } from "@agent-canvas/shared";
import { mergeLibrarySnapshots } from "./snapshot-merge";

function skill(catalogId: string, hostId: string, harness: "claude" | "codex"): LibrarySkill {
  const variantId = `${catalogId}:${harness}`;
  return {
    catalogId,
    id: "review",
    name: "review",
    desc: "Review changes",
    source: "local",
    repo: null,
    scope: "global",
    version: "abc123",
    harnesses: [harness],
    translatable: harness === "claude" ? ["codex"] : ["claude"],
    update: null,
    plugin: null,
    versions: [{ ver: "abc123", pass: null }],
    files: ["SKILL.md"],
    presets: [],
    nodes: { [hostId]: { state: "synced", ver: "abc123" } },
    variants: [
      {
        id: variantId,
        skillId: "review",
        name: "review",
        harness,
        source: "local",
        scope: "global",
        hostId,
        locator: `file:/tmp/${hostId}/${harness}/review`,
        path: `/tmp/${hostId}/${harness}/review`,
        version: "abc123",
        hash: "abc123",
        files: ["SKILL.md"],
        createdAt: "2026-01-01T00:00:00.000Z",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    translationLinks: [],
    translations: [],
  };
}

function snapshot(hostId: string, skills: LibrarySkill[]): LibrarySnapshotResponse {
  return {
    machines: [{ id: hostId, status: "live" }],
    managedSkills: [],
    skills,
    mcps: [],
    setups: [],
    presets: [],
    plugins: [],
  };
}

function mcp(hostId: string, version: string, updatedAt: string): LibraryMcp {
  return {
    id: "portable-mcp",
    name: `portable-mcp-${version}`,
    desc: `Portable MCP ${version}`,
    transport: "stdio",
    source: "local",
    repo: null,
    scope: "global",
    version,
    harnesses: ["claude"],
    tools: 0,
    env: [],
    update: null,
    plugin: null,
    runningIn: 0,
    needsRestart: false,
    nodes: { [hostId]: { state: "synced", ver: version } },
    status: "registry_only",
    definition: {
      id: "portable-mcp",
      name: `portable-mcp-${version}`,
      desc: `Portable MCP ${version}`,
      transport: "stdio",
      source: "local",
      repo: null,
      version,
      command: `portable-${version}`,
      args: [],
      env: [],
      headers: [],
      templates: { claude: `{"command":"portable-${version}"}` },
      secretRequirements: [],
      discoveredFrom: [],
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt,
    },
    activations: [],
    variants: [],
    definitionHostIds: [hostId],
    readiness: { [hostId]: { state: "ready", missing: [] } },
  };
}

function mcpSnapshot(hostId: string, item: LibraryMcp): LibrarySnapshotResponse {
  const value = snapshot(hostId, []);
  value.mcps = [item];
  return value;
}

describe("mergeLibrarySnapshots", () => {
  test("keeps managed assets distinct from discovered placements", () => {
    const local = snapshot("host-a", []);
    local.managedSkills = [
      {
        id: "managed-review",
        skillId: "review",
        name: "Review",
        desc: "Review carefully.",
        revision: "abc123",
        files: ["SKILL.md"],
        ownerHostId: "host-a",
        sourceVariantIds: ["variant-a"],
        createdAt: "2026-07-16T00:00:00.000Z",
        updatedAt: "2026-07-16T00:00:00.000Z",
      },
    ];

    const merged = mergeLibrarySnapshots([local]);

    expect(merged.managedSkills).toHaveLength(1);
    expect(merged.skills).toHaveLength(0);
  });

  test("keeps unrelated same-name placements separate and does not invent missing obligations", () => {
    const other = skill("host-b:global:review", "host-b", "claude");
    other.variants[0].hash = "different-content";
    const merged = mergeLibrarySnapshots([
      snapshot("host-a", [skill("host-a:global:review", "host-a", "claude")]),
      snapshot("host-b", [other]),
    ]);

    expect(merged.skills).toHaveLength(2);
    expect(Object.keys(merged.skills[0].nodes)).toHaveLength(1);
    expect(Object.keys(merged.skills[1].nodes)).toHaveLength(1);
    expect(
      merged.skills.every(
        (item) => !Object.values(item.nodes).some((node) => node.state === "missing"),
      ),
    ).toBe(true);
  });

  test("merges identical content across hosts and agents while retaining every location", () => {
    const catalogId = "host-a:global:review";
    const merged = mergeLibrarySnapshots([
      snapshot("host-a", [skill(catalogId, "host-a", "claude")]),
      snapshot("host-b", [skill("another-placement", "host-b", "codex")]),
    ]);

    expect(merged.skills).toHaveLength(1);
    expect(merged.skills[0].harnesses.sort()).toEqual(["claude", "codex"]);
    expect(merged.skills[0].variants).toHaveLength(2);
    expect(Object.keys(merged.skills[0].nodes).sort()).toEqual(["host-a", "host-b"]);
    expect(merged.skills[0].translatable).toEqual([]);
    expect(merged.skills[0].catalogId).toBe("skill-content:review:abc123");
  });

  test("catalog identity survives snapshot order, loss of a copy, and repeated aggregation", () => {
    const a = snapshot("host-a", [skill("placement-a", "host-a", "claude")]);
    const b = snapshot("host-b", [skill("placement-b", "host-b", "codex")]);
    const original = JSON.stringify([a, b]);
    const merged = mergeLibrarySnapshots([a, b]);
    for (const value of [
      mergeLibrarySnapshots([b, a]),
      mergeLibrarySnapshots([b]),
      mergeLibrarySnapshots([merged, a]),
    ])
      expect(value.skills[0].catalogId).toBe(merged.skills[0].catalogId);
    expect(mergeLibrarySnapshots([merged, a]).skills[0].variants).toHaveLength(2);
    expect(JSON.stringify([a, b])).toBe(original);
  });

  test("splits older same-name groups by content even with a shared catalog identity", () => {
    const a = skill("shared-placement", "host-a", "claude");
    const b = skill("shared-placement", "host-a", "codex");
    b.variants[0].hash = "different-content";
    a.variants.push(...b.variants);
    const merged = mergeLibrarySnapshots([snapshot("host-a", [a])]);
    expect(merged.skills).toHaveLength(2);
    expect(merged.skills.map((item) => item.variants.length)).toEqual([1, 1]);
  });

  test("does not infer equivalence from version or name when fingerprints are absent", () => {
    const a = skill("placement-a", "host-a", "claude");
    const b = skill("placement-b", "host-b", "claude");
    a.variants[0].hash = "";
    b.variants[0].hash = "";
    expect(mergeLibrarySnapshots([snapshot("host-a", [a, b])]).skills).toHaveLength(2);
  });

  test("derives a placement identity for older remote daemons", () => {
    const { catalogId: _catalogId, ...legacy } = skill("legacy", "host-old", "claude");

    const merged = mergeLibrarySnapshots([snapshot("host-old", [legacy as LibrarySkill])]);

    expect(merged.skills[0].catalogId).toBe("skill-content:review:abc123");
  });

  test("converges on the newest MCP definition regardless of snapshot order", () => {
    const mergeVersions = (reverse: boolean) => {
      const older = mcpSnapshot("host-old", mcp("host-old", "v1", "2026-07-16T00:00:00.000Z"));
      const newer = mcpSnapshot("host-new", mcp("host-new", "v2", "2026-07-16T01:00:00.000Z"));
      return mergeLibrarySnapshots(reverse ? [newer, older] : [older, newer]).mcps[0];
    };

    for (const merged of [mergeVersions(false), mergeVersions(true)]) {
      expect(merged.version).toBe("v2");
      expect(merged.name).toBe("portable-mcp-v2");
      expect(merged.definition.version).toBe("v2");
      expect(merged.definition.command).toBe("portable-v2");
      expect(merged.definition.templates?.claude).toContain("portable-v2");
    }
  });
});
