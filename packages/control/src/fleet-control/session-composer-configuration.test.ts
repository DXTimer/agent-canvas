import { strict as assert } from "node:assert";
import test from "node:test";

import {
  DEFAULT_SESSION_COMPOSER_CONFIGURATION,
  DEFAULT_SESSION_RUNTIME_MODE_PREFERENCE,
  readLastSuccessfulSessionRuntimeMode,
  readSessionComposerConfiguration,
  readSessionRuntimeModePreference,
  sanitizeSessionComposerConfiguration,
  SESSION_COMPOSER_CONFIGURATION_STORAGE_KEY,
  sessionComposerConfigurationChanged,
  writeSessionRuntimeModePreference,
  writeSessionComposerConfiguration,
} from "./session-composer-configuration";

function memoryStorage(initial?: string) {
  const map = new Map<string, string>();
  if (initial !== undefined) {
    map.set(SESSION_COMPOSER_CONFIGURATION_STORAGE_KEY, initial);
  }
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

test("composer configuration round-trips reusable session settings", () => {
  const storage = memoryStorage();
  const configuration = {
    cHost: "host-a",
    cProject: "project-a",
    cWorktree: true,
    cClaudeChrome: true,
    cTool: "codex",
    cProviderInstanceId: "codex-app-server",
  };

  writeSessionComposerConfiguration(configuration, storage);

  assert.deepEqual(readSessionComposerConfiguration(storage), configuration);
});

test("composer configuration defaults when storage is empty or malformed", () => {
  assert.deepEqual(
    readSessionComposerConfiguration(memoryStorage()),
    DEFAULT_SESSION_COMPOSER_CONFIGURATION,
  );
  assert.deepEqual(
    readSessionComposerConfiguration(memoryStorage("{not-json")),
    DEFAULT_SESSION_COMPOSER_CONFIGURATION,
  );
});

test("composer configuration sanitizes malformed fields and drops a project without a host", () => {
  assert.deepEqual(
    sanitizeSessionComposerConfiguration({
      cHost: 42,
      cProject: "project-a",
      cWorktree: "yes",
      cTool: "",
      cProviderInstanceId: null,
      cPrompt: "must not persist",
      cRuntimeMode: "full-access",
    }),
    DEFAULT_SESSION_COMPOSER_CONFIGURATION,
  );
});

test("composer configuration change detection ignores non-configuration state", () => {
  const previous = { ...DEFAULT_SESSION_COMPOSER_CONFIGURATION };
  assert.equal(sessionComposerConfigurationChanged(previous, { ...previous }), false);
  assert.equal(
    sessionComposerConfigurationChanged(previous, { ...previous, cWorktree: true }),
    true,
  );
  assert.equal(
    sessionComposerConfigurationChanged(previous, { ...previous, cClaudeChrome: true }),
    true,
  );
});

test("the last completed session runtime mode persists independently of draft configuration", () => {
  const storage = memoryStorage();

  assert.equal(
    writeSessionRuntimeModePreference(
      {
        runtimeMode: "auto",
        completedAt: "2026-09-20T10:00:00.000Z",
        operationId: "launch-new",
      },
      storage,
    ),
    true,
  );
  writeSessionComposerConfiguration(
    {
      cHost: "host-a",
      cProject: "project-a",
      cWorktree: false,
      cClaudeChrome: false,
      cTool: "codex",
      cProviderInstanceId: "codex-app-server",
    },
    storage,
  );

  assert.equal(readLastSuccessfulSessionRuntimeMode(storage), "auto");
});

test("older ready launches cannot roll back a newer runtime mode preference", () => {
  const storage = memoryStorage();
  writeSessionRuntimeModePreference(
    {
      runtimeMode: "full-access",
      completedAt: "2026-09-20T10:00:00.000Z",
      operationId: "launch-new",
    },
    storage,
  );

  assert.equal(
    writeSessionRuntimeModePreference(
      {
        runtimeMode: "approval-required",
        completedAt: "2026-09-20T09:00:00.000Z",
        operationId: "launch-old",
      },
      storage,
    ),
    false,
  );
  assert.equal(readSessionRuntimeModePreference(storage).runtimeMode, "full-access");
});

test("malformed runtime mode preferences fall back safely", () => {
  const storage = memoryStorage();
  storage.setItem(
    "agent-canvas:session-runtime-mode-preference:v1",
    JSON.stringify({
      runtimeMode: "unrestricted-ish",
      completedAt: "2026-09-20T10:00:00.000Z",
      operationId: "launch-a",
    }),
  );

  assert.deepEqual(
    readSessionRuntimeModePreference(storage),
    DEFAULT_SESSION_RUNTIME_MODE_PREFERENCE,
  );
});
