import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type { LibraryManagedSkill, LibraryMcp } from "@agent-canvas/shared";
import {
  buildComposerBundleOptions,
  buildComposerLibraryOptions,
  composerLibraryItemLabels,
  filterComposerLibraryOptions,
  harnessForRuntimeAdapter,
} from "./composer-library-model";
import { withLibraryBundle } from "./library-session-handoff";

function mcp(
  overrides: Partial<Omit<LibraryMcp, "nodes">> & { nodes?: Record<string, string> },
): LibraryMcp {
  return {
    id: "linear",
    name: "linear",
    desc: "Issue tracking",
    transport: "http",
    harnesses: ["claude"],
    status: "active",
    nodes: { "host-a": "synced" },
    ...overrides,
  } as unknown as LibraryMcp;
}

const adapter = "claude-code" as const;

test("only MCPs the harness supports are offered", () => {
  const options = buildComposerLibraryOptions({
    mcps: [mcp({}), mcp({ id: "codex-only", name: "codex-only", harnesses: ["codex"] })],
    hostId: "host-a",
    runtimeAdapter: adapter,
  });
  assert.deepEqual(
    options.map((option) => option.assetId),
    ["linear"],
  );
});

test("only MCPs the selected host can materialize are offered", () => {
  const options = buildComposerLibraryOptions({
    mcps: [mcp({}), mcp({ id: "elsewhere", name: "elsewhere", nodes: { "host-b": "synced" } })],
    hostId: "host-a",
    runtimeAdapter: adapter,
  });
  assert.deepEqual(
    options.map((option) => option.assetId),
    ["linear"],
  );
});

test("a registry-only definition falls back to its definition hosts", () => {
  const options = buildComposerLibraryOptions({
    mcps: [
      mcp({
        id: "fresh",
        name: "fresh",
        status: "registry_only",
        harnesses: [],
        definition: {
          id: "fresh",
          name: "fresh",
          transport: "stdio",
          command: "probe",
        } as LibraryMcp["definition"],
        nodes: {},
        definitionHostIds: ["host-a"],
      }),
    ],
    hostId: "host-a",
    runtimeAdapter: adapter,
  });
  assert.equal(options.length, 1, "an un-activated definition is exactly what this picker is for");
});

test("yanked and invalid definitions are never offered", () => {
  const options = buildComposerLibraryOptions({
    mcps: [
      mcp({ id: "yanked", name: "yanked", status: "yanked" }),
      mcp({ id: "invalid", name: "invalid", status: "invalid" }),
      mcp({}),
    ],
    hostId: "host-a",
    runtimeAdapter: adapter,
  });
  assert.deepEqual(
    options.map((option) => option.assetId),
    ["linear"],
  );
});

test("missing host secrets are surfaced rather than hidden", () => {
  const [option] = buildComposerLibraryOptions({
    mcps: [mcp({ readiness: { "host-a": { state: "missing_secrets", missing: ["env:TOKEN"] } } })],
    hostId: "host-a",
    runtimeAdapter: adapter,
  });
  assert.equal(option.ready, false);
  assert.equal(option.missingSecrets, 1);
});

test("an unsupported runtime adapter offers nothing", () => {
  assert.deepEqual(
    buildComposerLibraryOptions({
      mcps: [mcp({})],
      hostId: "host-a",
      runtimeAdapter: "gemini" as never,
    }),
    [],
  );
  assert.equal(harnessForRuntimeAdapter("codex-cli"), "codex");
});

test("already-attached MCPs drop out of the picker", () => {
  const options = buildComposerLibraryOptions({
    mcps: [mcp({}), mcp({ id: "posthog", name: "posthog" })],
    hostId: "host-a",
    runtimeAdapter: adapter,
  });
  assert.deepEqual(
    filterComposerLibraryOptions(options, "", [{ kind: "mcp", assetId: "linear" }]).map(
      (option) => option.assetId,
    ),
    ["posthog"],
  );
});

test("an attached SKILL never masks an MCP that shares its id", () => {
  const options = buildComposerLibraryOptions({
    mcps: [mcp({})],
    hostId: "host-a",
    runtimeAdapter: adapter,
  });
  assert.equal(
    filterComposerLibraryOptions(options, "", [{ kind: "skill", assetId: "linear" }]).length,
    1,
  );
});

test("search ranks an exact name above a description match", () => {
  const options = buildComposerLibraryOptions({
    mcps: [
      mcp({ id: "notion", name: "notion", desc: "Pages and linear notes" }),
      mcp({ id: "linear", name: "linear", desc: "Issues" }),
    ],
    hostId: "host-a",
    runtimeAdapter: adapter,
  });
  assert.deepEqual(
    filterComposerLibraryOptions(options, "linear", []).map((option) => option.assetId),
    ["linear", "notion"],
  );
});

test("attached assets get readable labels, skills included", () => {
  const label = composerLibraryItemLabels({
    mcps: [mcp({ id: "mcp_01", name: "posthog" })],
    managedSkills: [{ id: "sk_01", name: "changelog" } as LibraryManagedSkill],
  });
  assert.equal(label({ kind: "mcp", assetId: "mcp_01" }), "posthog");
  assert.equal(label({ kind: "skill", assetId: "sk_01" }), "changelog");
  assert.equal(label({ kind: "mcp", assetId: "gone" }), "gone");
});

test("bundles are offered for the composer's agent, and attaching one adds all its items", () => {
  const presets = [
    {
      id: "p1",
      ownerHostId: "h",
      name: "Review kit",
      color: "#000",
      desc: "",
      items: [
        { kind: "skill" as const, assetId: "s1" },
        { kind: "mcp" as const, assetId: "m1" },
      ],
      createdAt: "",
      updatedAt: "",
    },
    {
      id: "p2",
      ownerHostId: "h",
      name: "Claude only",
      color: "#000",
      desc: "",
      items: [{ kind: "mcp" as const, assetId: "m2" }],
      target: { harness: "claude" as const },
      createdAt: "",
      updatedAt: "",
    },
  ];
  const options = buildComposerBundleOptions({
    presets,
    attached: [],
    runtimeAdapter: "codex-cli",
  });
  expect(options).toEqual([
    { presetId: "p1", label: "Review kit", description: "1 skill · 1 MCP server" },
  ]);
  expect(withLibraryBundle(null, presets[0]!)).toEqual({
    presetId: "p1",
    items: presets[0]!.items,
  });
  // Mixed with something already attached, the bundle is not recorded as the source.
  expect(withLibraryBundle({ items: [{ kind: "mcp", assetId: "m9" }] }, presets[0]!)).toEqual({
    items: [{ kind: "mcp", assetId: "m9" }, ...presets[0]!.items],
  });
});
