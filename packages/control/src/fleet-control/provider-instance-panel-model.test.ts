import { strict as assert } from "node:assert";
import test from "node:test";
import type { ProviderInstanceRecord } from "@agent-canvas/shared";
import {
  groupProviderInstances,
  summarizeConfig,
  toProviderInstanceCardModel,
} from "./provider-instance-panel-model";

const AT = "2026-07-05T00:00:00.000Z";

function record(
  id: string,
  kind: ProviderInstanceRecord["kind"],
  transport: ProviderInstanceRecord["transport"],
  config: Record<string, unknown> = {},
  enabled = true,
): ProviderInstanceRecord {
  return {
    id,
    kind,
    hostId: "host-1",
    label: id,
    transport,
    config,
    enabled,
    createdAt: AT,
    updatedAt: AT,
  };
}

test("summarizeConfig renders a one-line summary and omits accentColor", () => {
  assert.equal(
    summarizeConfig({ model: "o4", args: ["--a", "b"], accentColor: "#fff" }),
    "model: o4, args: --a b",
  );
  assert.equal(summarizeConfig({ accentColor: "#fff" }), "");
});

test("card model marks seeded defaults non-deletable and customs deletable", () => {
  assert.equal(
    toProviderInstanceCardModel(record("claude-code", "claude-code", "claude-pty")).deletable,
    false,
  );
  assert.equal(
    toProviderInstanceCardModel(record("claude-sdk", "claude-code", "claude-sdk")).deletable,
    false,
  );
  assert.equal(
    toProviderInstanceCardModel(record("codex-cli-work", "codex-cli", "codex-pty")).deletable,
    true,
  );
});

test("card model surfaces a normalized accent from config, else undefined", () => {
  assert.equal(
    toProviderInstanceCardModel(
      record("x", "codex-cli", "codex-app-server", { accentColor: "#3fb950" }),
    ).accentColor,
    "#3fb950",
  );
  assert.equal(
    toProviderInstanceCardModel(
      record("y", "codex-cli", "codex-app-server", { accentColor: "not-a-color" }),
    ).accentColor,
    undefined,
  );
});

test("groupProviderInstances buckets by kind (claude, codex) with defaults first", () => {
  const groups = groupProviderInstances([
    record("codex-cli-work", "codex-cli", "codex-app-server"),
    record("codex-cli", "codex-cli", "codex-pty"),
    record("claude-code", "claude-code", "claude-pty"),
  ]);
  assert.deepEqual(
    groups.map((group) => group.kind),
    ["claude-code", "codex-cli"],
  );
  const codex = groups.find((group) => group.kind === "codex-cli")!;
  // Default (id === kind slug) sorts before the custom instance.
  assert.deepEqual(
    codex.cards.map((card) => card.id),
    ["codex-cli", "codex-cli-work"],
  );
  assert.equal(codex.brand, "Codex");
});
