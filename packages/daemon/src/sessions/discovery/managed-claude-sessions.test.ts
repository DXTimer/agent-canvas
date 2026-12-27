import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../../db/schema";
import { insertProviderInstance, insertSession, upsertProviderSessionBinding } from "../store";
import { listManagedClaudeDiscoverySessions } from "./managed-claude-sessions";
import {
  decodeClaudeProfileConfig,
  resolveClaudeRuntime,
} from "../provider-runtime/claude/claude-profile-config";

test("discovery reads only owned Claude PTY identities, respecting bindings and external profiles", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const at = "2026-10-01T00:00:00.000Z";
  for (const [id, transport] of [
    ["claude-code", "claude-pty"],
    ["custom-pty", "claude-pty"],
    ["custom-sdk", "claude-sdk"],
  ] as const)
    insertProviderInstance(db, {
      id,
      transport,
      hostId: "local",
      kind: "claude-code",
      enabled: true,
      label: id,
      config: {},
      createdAt: at,
      updatedAt: at,
    });
  const add = (id: string, overrides: Partial<SessionRecord> = {}, binding?: string) => {
    insertSession(db, {
      id,
      hostId: "local",
      contextId: "context",
      runtimeAdapter: "claude-code",
      status: "stopped",
      title: id,
      prompt: "A discovery read must not load this prompt or the context snapshot.",
      adapterSessionId: `native-${id}`,
      createdAt: at,
      updatedAt: at,
      ...overrides,
    });
    if (binding)
      upsertProviderSessionBinding(db, {
        sessionId: id,
        providerInstanceId: binding,
        status: "stopped",
      });
  };
  add("default");
  add(
    "external",
    { externalClaudeBackground: { configDir: "/other-claude", backgroundId: "background" } },
    "custom-pty",
  );
  add("sdk", {}, "custom-sdk");
  add("missing-provider", {}, "unknown-provider");
  add("no-native", { adapterSessionId: undefined });
  add("codex", { runtimeAdapter: "codex-cli" }, "custom-pty");
  add("foreign", { hostId: "remote" });
  add("moved-away", { placement: { ownerHostId: "remote", epoch: 1 } });
  add("non-authoritative", { hostId: "remote", placement: { ownerHostId: "local", epoch: 1 } });
  const rows = listManagedClaudeDiscoverySessions(db, "local", "/default-claude");
  expect(rows.sort((a, b) => a.sessionId.localeCompare(b.sessionId))).toEqual([
    {
      sessionId: "default",
      nativeSessionId: "native-default",
      configDir: "/default-claude",
      observeTranscript: false,
    },
    {
      sessionId: "external",
      nativeSessionId: "native-external",
      configDir: "/other-claude",
      providerInstanceId: "custom-pty",
      observeTranscript: true,
    },
  ]);
  db.prepare("UPDATE sessions SET external_claude_background_json = ? WHERE id = ?").run(
    "not-json",
    "default",
  );
  expect(listManagedClaudeDiscoverySessions(db, "local", "/default-claude")[0]).toMatchObject({
    configDir: "/default-claude",
    observeTranscript: false,
  });
  upsertProviderSessionBinding(db, {
    sessionId: "default",
    providerInstanceId: "claude-code",
    adapterSessionId: "continued-native",
    status: "running",
  });
  expect(listManagedClaudeDiscoverySessions(db, "local", "/default-claude")[0]).toMatchObject({
    nativeSessionId: "continued-native",
    observationThreadId: "native-default",
  });
  const identity = resolveClaudeRuntime(
    decodeClaudeProfileConfig({ homePath: "/personal-claude" }),
    {
      profile: { hostId: "local", instanceId: "custom-pty" },
      configRevision: "revision",
      transport: "claude-pty",
      cwd: "/repo",
      homeDirectory: "/home/user",
      configurationBaseDirectory: "/daemon",
      environment: {},
      defaultExecutable: "/bin/claude",
    },
  ).identity;
  add("managed-profile", {}, "custom-pty");
  upsertProviderSessionBinding(db, {
    sessionId: "managed-profile",
    providerInstanceId: "custom-pty",
    status: "running",
    runtimePayload: { claudeRuntime: identity },
  });
  expect(
    listManagedClaudeDiscoverySessions(db, "local", "/default-claude").find(
      (row) => row.sessionId === "managed-profile",
    )?.configDir,
  ).toBe("/personal-claude");
  db.prepare("UPDATE provider_session_bindings SET runtime_payload = ? WHERE session_id = ?").run(
    JSON.stringify({ claudeRuntime: { configDirectory: "/untrusted" } }),
    "managed-profile",
  );
  expect(
    listManagedClaudeDiscoverySessions(db, "local", "/default-claude").some(
      (row) => row.sessionId === "managed-profile",
    ),
  ).toBe(false);
  db.close();
});
