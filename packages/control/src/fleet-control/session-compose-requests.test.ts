import { strict as assert } from "node:assert";
import test from "node:test";
import type { State } from "./types";
import { startSessionRequestFromCompose } from "./session-compose-requests";

function composeState(overrides: Partial<State> = {}): State {
  return {
    cProviderInstanceId: "",
    cRuntimeMode: "approval-required",
    cClaudeChrome: false,
    cLibraryOverlay: null,
    cLiveSources: [],
    cWorktree: false,
    cSourceCanvas: null,
    ...overrides,
  } as unknown as State;
}

test("threads the explicitly selected provider instance and keeps the kind as runtimeAdapter", () => {
  const request = startSessionRequestFromCompose({
    state: composeState({ cProviderInstanceId: "codex-app-server" }),
    hostId: "host-1",
    contextId: "ctx-1",
    projectId: "proj-1",
    runtimeAdapter: "codex-cli",
    prompt: "do the thing",
  });
  assert.equal(request.providerInstanceId, "codex-app-server");
  // runtimeAdapter is unchanged — it stays the instance's kind for daemon fallbacks.
  assert.equal(request.runtimeAdapter, "codex-cli");
  // The daemon asks the selected provider to synthesize the title before it
  // provisions an optional worktree.
  assert.equal(request.title, undefined);
});

test("full access remains compatible with daemons that only understand the legacy bypass bit", () => {
  const request = startSessionRequestFromCompose({
    state: composeState({
      cProviderInstanceId: "claude-code",
      cRuntimeMode: "full-access",
    }),
    runtimeAdapter: "claude-code",
    prompt: "do the thing",
  });

  assert.equal(request.launchOptions?.runtimeMode, "full-access");
  assert.equal(request.launchOptions?.bypassPermissions, true);
});

test("threads a temporary Library overlay without turning it into persistent setup state", () => {
  const libraryOverlay = {
    presetId: "ios-review",
    items: [
      { kind: "skill" as const, assetId: "review" },
      { kind: "mcp" as const, assetId: "ios-mcp" },
    ],
  };
  const request = startSessionRequestFromCompose({
    state: composeState({ cLibraryOverlay: libraryOverlay }),
    runtimeAdapter: "codex-cli",
    prompt: "review the app",
  });
  assert.deepEqual(request.launchOptions?.libraryOverlay, libraryOverlay);
});

test("defaults providerInstanceId to the kind's new-session default when nothing is picked", () => {
  // SDK-first: a new Claude session with no explicit pick binds to the claude-sdk
  // instance (the primary structured experience), NOT the claude-pty kind slug.
  const claude = startSessionRequestFromCompose({
    state: composeState({ cProviderInstanceId: "" }),
    runtimeAdapter: "claude-code",
    prompt: "hello",
  });
  assert.equal(claude.providerInstanceId, "claude-sdk");
  assert.equal(claude.runtimeAdapter, "claude-code");

  const codex = startSessionRequestFromCompose({
    state: composeState({ cProviderInstanceId: "" }),
    runtimeAdapter: "codex-cli",
    prompt: "hello",
  });
  assert.equal(codex.providerInstanceId, "codex-cli");

  assert.equal(codex.mode, "real");
});

test("threads a canvas source context package into session launch", () => {
  const request = startSessionRequestFromCompose({
    state: composeState({
      cSourceCanvas: {
        canvasId: "canvas-1",
        sourceNodeId: "source-node-1",
        composedNodeIds: ["source-node-1", "task-node-1"],
        contextPackageId: "canvas-context-1",
        prompt: "Use the source",
        warnings: [],
      },
    }),
    runtimeAdapter: "codex-cli",
    prompt: "Use the source",
  });

  assert.equal(request.contextPackageId, "canvas-context-1");
  assert.equal(request.contextMode, "pinned");
});

test("threads composer source capabilities into a live session", () => {
  const liveSources = [
    { integrationInstanceId: "notion-main", capabilityProfileIds: ["read-content"] },
    { integrationInstanceId: "linear-main", capabilityProfileIds: ["read-content"] },
  ];
  const request = startSessionRequestFromCompose({
    state: composeState({ cLiveSources: liveSources }),
    runtimeAdapter: "codex-cli",
    prompt: "Summarize the GTM collection and find related issues",
  });

  assert.deepEqual(request.liveCapabilities, liveSources);
  assert.equal(request.contextMode, "live");
});

test("combines a pinned canvas package with composer sources as hybrid context", () => {
  const request = startSessionRequestFromCompose({
    state: composeState({
      cLiveSources: [
        { integrationInstanceId: "notion-main", capabilityProfileIds: ["read-content"] },
      ],
      cSourceCanvas: {
        canvasId: "canvas-1",
        sourceNodeId: "source-node-1",
        composedNodeIds: ["source-node-1"],
        contextPackageId: "canvas-context-1",
        prompt: "Use both",
        warnings: [],
      },
    }),
    runtimeAdapter: "codex-cli",
    prompt: "Use both",
  });

  assert.equal(request.contextPackageId, "canvas-context-1");
  assert.equal(request.contextMode, "hybrid");
  assert.equal(request.liveCapabilities?.[0]?.integrationInstanceId, "notion-main");
});
