import { strict as assert } from "node:assert";
import { test } from "bun:test";
import type { ProviderInstanceRecord } from "@agent-canvas/shared";
import {
  providerInstanceForLibraryHandoff,
  withLibraryOverlayItem,
  withoutLibraryOverlayItem,
} from "./library-session-handoff";

function instance(overrides: Partial<ProviderInstanceRecord>): ProviderInstanceRecord {
  return {
    id: "claude-pty",
    kind: "claude-code",
    transport: "claude-pty",
    label: "Claude · terminal",
    enabled: true,
    ...overrides,
  } as ProviderInstanceRecord;
}

const instances = [
  instance({}),
  instance({ id: "claude-sdk", transport: "claude-sdk", label: "Claude · SDK" }),
  instance({ id: "claude-acp", transport: "acp" as never, label: "Claude · ACP" }),
  instance({ id: "codex-pty", kind: "codex-cli", transport: "codex-pty", label: "Codex" }),
  instance({ id: "claude-pty-off", enabled: false }),
];

test("a Library hand-off keeps an explicitly chosen PTY profile", () => {
  assert.equal(
    providerInstanceForLibraryHandoff({
      instances,
      currentInstanceId: "claude-pty",
      targetTool: "claude",
    }),
    "claude-pty",
  );
});

test("a hand-off that retargets the harness drops the now-wrong profile", () => {
  assert.equal(
    providerInstanceForLibraryHandoff({
      instances,
      currentInstanceId: "claude-pty",
      targetTool: "codex",
    }),
    "",
  );
});

test("an ACP profile is dropped because overlays cannot be materialized for it", () => {
  assert.equal(
    providerInstanceForLibraryHandoff({
      instances,
      currentInstanceId: "claude-acp",
      targetTool: "claude",
    }),
    "",
  );
});

test("an unknown or disabled profile falls back to the composer default", () => {
  assert.equal(
    providerInstanceForLibraryHandoff({
      instances,
      currentInstanceId: "claude-pty-off",
      targetTool: "claude",
    }),
    "",
  );
  assert.equal(
    providerInstanceForLibraryHandoff({
      instances,
      currentInstanceId: "nope",
      targetTool: "claude",
    }),
    "",
  );
  assert.equal(
    providerInstanceForLibraryHandoff({ instances, currentInstanceId: "", targetTool: "claude" }),
    "",
  );
});

test("an unknown target tool keeps whatever profile is held", () => {
  assert.equal(
    providerInstanceForLibraryHandoff({
      instances,
      currentInstanceId: "claude-pty",
      targetTool: "gemini",
    }),
    "claude-pty",
  );
});

test("attaching Library assets accumulates instead of replacing", () => {
  const first = withLibraryOverlayItem(null, { kind: "mcp", assetId: "linear" });
  const second = withLibraryOverlayItem(first, { kind: "mcp", assetId: "posthog" });
  const third = withLibraryOverlayItem(second, { kind: "skill", assetId: "changelog" });
  assert.deepEqual(third.items, [
    { kind: "mcp", assetId: "linear" },
    { kind: "mcp", assetId: "posthog" },
    { kind: "skill", assetId: "changelog" },
  ]);
});

test("attaching the same asset twice is a no-op", () => {
  const once = withLibraryOverlayItem(null, { kind: "mcp", assetId: "linear" });
  assert.deepEqual(withLibraryOverlayItem(once, { kind: "mcp", assetId: "linear" }).items, [
    { kind: "mcp", assetId: "linear" },
  ]);
});

test("a skill and an MCP sharing an id are different assets", () => {
  const overlay = withLibraryOverlayItem(
    withLibraryOverlayItem(null, { kind: "mcp", assetId: "shared" }),
    { kind: "skill", assetId: "shared" },
  );
  assert.equal(overlay.items.length, 2);
});

test("attaching to a preset overlay drops the preset claim", () => {
  const seeded = { presetId: "research", items: [{ kind: "mcp" as const, assetId: "linear" }] };
  const grown = withLibraryOverlayItem(seeded, { kind: "mcp", assetId: "posthog" });
  assert.equal(grown.presetId, undefined);
  assert.equal(grown.items.length, 2);
});

test("an untouched preset overlay keeps its preset id", () => {
  const seeded = { presetId: "research", items: [{ kind: "mcp" as const, assetId: "linear" }] };
  assert.equal(
    withLibraryOverlayItem(seeded, { kind: "mcp", assetId: "linear" }).presetId,
    "research",
  );
});

test("detaching the last asset collapses the overlay to null", () => {
  const overlay = withLibraryOverlayItem(null, { kind: "mcp", assetId: "linear" });
  assert.equal(withoutLibraryOverlayItem(overlay, { kind: "mcp", assetId: "linear" }), null);
});

test("detaching one of several assets keeps the rest", () => {
  const overlay = withLibraryOverlayItem(
    withLibraryOverlayItem(null, { kind: "mcp", assetId: "linear" }),
    { kind: "mcp", assetId: "posthog" },
  );
  assert.deepEqual(withoutLibraryOverlayItem(overlay, { kind: "mcp", assetId: "linear" })?.items, [
    { kind: "mcp", assetId: "posthog" },
  ]);
});
