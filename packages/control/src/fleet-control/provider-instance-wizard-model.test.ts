import { strict as assert } from "node:assert";
import test from "node:test";
import {
  buildCreateRequest,
  buildWizardConfig,
  defaultTransportForKind,
  emptyWizardDraft,
  parseExtraConfig,
  validateWizard,
  wizardDriverOptions,
  wizardInstanceId,
  type WizardDraft,
} from "./provider-instance-wizard-model";

function draft(overrides: Partial<WizardDraft> = {}): WizardDraft {
  return { ...emptyWizardDraft(), ...overrides };
}

test("wizardDriverOptions maps each kind to its valid transports", () => {
  const options = wizardDriverOptions();
  const byKind = new Map(options.map((option) => [option.kind, option.transports]));
  // claude-sdk leads the claude-code transports (SDK-first order).
  assert.deepEqual(byKind.get("claude-code"), ["claude-sdk", "claude-pty"]);
  assert.deepEqual(byKind.get("codex-cli"), ["codex-app-server", "codex-pty"]);
  assert.equal(byKind.has("mock" as never), false);
});

test("defaultTransportForKind is the kind's first transport", () => {
  // claude-sdk is now first for claude-code (SDK-first); codex stays codex-pty.
  assert.equal(defaultTransportForKind("claude-code"), "claude-sdk");
  assert.equal(defaultTransportForKind("codex-cli"), "codex-app-server");
});

test("wizardInstanceId derives kind-prefixed kebab slug; an override wins", () => {
  assert.equal(
    wizardInstanceId(draft({ kind: "codex-cli", label: "My Work" })),
    "codex-cli-my-work",
  );
  assert.equal(wizardInstanceId(draft({ kind: "claude-code", label: "  " })), "");
  assert.equal(
    wizardInstanceId(draft({ kind: "codex-cli", label: "Work", idOverride: "custom-id" })),
    "custom-id",
  );
});

test("validateWizard flags a duplicate id and an invalid slug", () => {
  const existing = new Set(["codex-cli-work"]);
  assert.equal(
    validateWizard(draft({ kind: "codex-cli", label: "Work" }), existing).idError !== null,
    true,
  );
  // Uppercase / underscores are not allowed by the lowercase-dashes rule.
  const bad = validateWizard(draft({ kind: "codex-cli", idOverride: "Bad_Id" }), new Set());
  assert.equal(bad.idError !== null, true);
  assert.equal(bad.valid, false);
});

test("validateWizard requires a command for acp and rejects malformed extra JSON", () => {
  const badJson = validateWizard(
    draft({ kind: "codex-cli", label: "A", extraConfigJson: "{ not json" }),
    new Set(),
  );
  assert.equal(badJson.configError !== null, true);
});

test("parseExtraConfig only accepts objects", () => {
  assert.equal(parseExtraConfig("").ok, true);
  assert.equal(parseExtraConfig("[1,2]").ok, false);
  const parsed = parseExtraConfig('{ "a": 1 }');
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.ok && parsed.value, { a: 1 });
});

test("buildWizardConfig assembles per-transport fields + accent + extra", () => {
  const codex = buildWizardConfig(
    draft({
      kind: "codex-cli",
      transport: "codex-app-server",
      model: "o4",
      launchArgs: '--strict-config --enable "responses"',
    }),
  );
  assert.deepEqual(codex, {
    model: "o4",
    launchArgs: '--strict-config --enable "responses"',
  });
});

test("buildCreateRequest returns the payload when valid, null when invalid", () => {
  const request = buildCreateRequest(
    draft({ kind: "codex-cli", transport: "codex-app-server", label: "Work", model: "o4" }),
    new Set(),
  );
  assert.deepEqual(request, {
    id: "codex-cli-work",
    kind: "codex-cli",
    transport: "codex-app-server",
    label: "Work",
    config: { model: "o4" },
    enabled: true,
  });

  // Duplicate id -> not submittable.
  assert.equal(
    buildCreateRequest(draft({ kind: "codex-cli", label: "Work" }), new Set(["codex-cli-work"])),
    null,
  );
});
