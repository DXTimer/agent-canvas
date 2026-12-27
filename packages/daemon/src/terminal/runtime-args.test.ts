import { strict as assert } from "node:assert";
import { test } from "bun:test";
import type { FilesystemContextRecord, SessionRecord } from "@agent-canvas/shared";
import { claudePtyArgs, codexLaunchFlags, codexPtyArgs, terminalRuntimeEnv } from "./runtime-args";

const context: FilesystemContextRecord = {
  id: "ctx-1",
  hostId: "host-1",
  path: "/repo",
  type: "repo_main",
  label: "repo",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastUsedAt: "2026-01-01T00:00:00.000Z",
};

const session: SessionRecord = {
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "claude-code",
  status: "created",
  title: "Test",
  prompt: "do work",
  launchOptions: { bypassPermissions: true, claudeChrome: true },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

test("claude PTY args retain user plugin settings and selected launch flags", () => {
  assert.deepEqual(claudePtyArgs(session, "/settings.json", { prompt: session.prompt }), [
    "--setting-sources",
    "user,project,local",
    "--settings",
    "/settings.json",
    "--dangerously-skip-permissions",
    "--chrome",
    "--session-id",
    "session-1",
    "do work",
  ]);
});

test("Claude PTY can launch a relocated replay under a new native session id", () => {
  assert.deepEqual(
    claudePtyArgs(
      { ...session, adapterSessionId: "22222222-2222-4222-8222-222222222222" },
      "/settings.json",
      { prompt: "replay the handoff", launchOptions: {} },
    ),
    [
      "--setting-sources",
      "user,project,local",
      "--settings",
      "/settings.json",
      "--session-id",
      "22222222-2222-4222-8222-222222222222",
      "replay the handoff",
    ],
  );
});

test("native PTY resume args do not resubmit the original prompt", () => {
  assert.deepEqual(
    claudePtyArgs(session, "/settings.json", {
      resumeId: "claude-session",
      launchOptions: {},
    }),
    [
      "--setting-sources",
      "user,project,local",
      "--settings",
      "/settings.json",
      "--resume",
      "claude-session",
    ],
  );
  assert.deepEqual(
    codexPtyArgs(context, {
      kind: "resume",
      adapterSessionId: "codex-session",
      launchOptions: {},
    }),
    ["resume", "--cd", "/repo", "codex-session"],
  );
});

test("codex PTY args include the bypass flag before the prompt", () => {
  assert.deepEqual(
    codexPtyArgs(context, {
      kind: "resume",
      adapterSessionId: "codex-session",
      prompt: "continue",
      launchOptions: { bypassPermissions: true },
    }),
    [
      "resume",
      "--cd",
      "/repo",
      "--dangerously-bypass-approvals-and-sandbox",
      "codex-session",
      "continue",
    ],
  );
});

test("codex network access stays inside workspace-write and loses to full bypass", () => {
  assert.deepEqual(codexLaunchFlags({ networkAccess: true }), [
    "-c",
    "sandbox_workspace_write.network_access=true",
  ]);
  assert.deepEqual(codexLaunchFlags({ networkAccess: true, bypassPermissions: true }), [
    "--dangerously-bypass-approvals-and-sandbox",
  ]);
  assert.deepEqual(
    codexPtyArgs(context, {
      kind: "start",
      prompt: "fetch context",
      launchOptions: { networkAccess: true },
    }),
    ["--cd", "/repo", "-c", "sandbox_workspace_write.network_access=true", "fetch context"],
  );
});

test("typed runtime modes map to native Codex and Claude CLI policies", () => {
  const matrix = [
    {
      mode: "approval-required" as const,
      codex: ["-a", "on-request", "-s", "read-only"],
      claude: ["--permission-mode", "default"],
    },
    {
      mode: "auto-accept-edits" as const,
      codex: ["-a", "on-request", "-s", "workspace-write"],
      claude: ["--permission-mode", "acceptEdits"],
    },
    {
      mode: "auto" as const,
      codex: [
        "-a",
        "on-request",
        "-s",
        "workspace-write",
        "-c",
        'approvals_reviewer="auto_review"',
      ],
      claude: ["--permission-mode", "auto"],
    },
    {
      mode: "full-access" as const,
      codex: ["--dangerously-bypass-approvals-and-sandbox"],
      claude: ["--dangerously-skip-permissions"],
    },
  ];
  for (const row of matrix) {
    assert.deepEqual(codexLaunchFlags({ runtimeMode: row.mode }), row.codex);
    const args = claudePtyArgs(
      { ...session, launchOptions: { runtimeMode: row.mode } },
      "/tmp/settings.json",
    );
    assert.deepEqual(args.slice(4, 4 + row.claude.length), row.claude);
  }
});

test("agent PTYs do not inherit daemon-owned credentials", () => {
  const previous = process.env.AGENT_CANVAS_V2_POSTGRES_PASSWORD;
  process.env.AGENT_CANVAS_V2_POSTGRES_PASSWORD = "pty-secret-canary";
  try {
    const env = terminalRuntimeEnv({ HOME: "/private/agent-home" });
    assert.equal(env.AGENT_CANVAS_V2_POSTGRES_PASSWORD, undefined);
    assert.equal(env.HOME, "/private/agent-home");
    assert.equal(env.TERM, "xterm-256color");
    assert.equal(env.COLORTERM, "truecolor");
    assert.equal(env.FORCE_COLOR, "3");
  } finally {
    if (previous === undefined) delete process.env.AGENT_CANVAS_V2_POSTGRES_PASSWORD;
    else process.env.AGENT_CANVAS_V2_POSTGRES_PASSWORD = previous;
  }
});

test("Claude PTYs enable rmux truecolor and retain explicit preferences", () => {
  const previous = process.env.CLAUDE_CODE_TMUX_TRUECOLOR;
  delete process.env.CLAUDE_CODE_TMUX_TRUECOLOR;
  try {
    assert.equal(terminalRuntimeEnv(undefined, "claude-code").CLAUDE_CODE_TMUX_TRUECOLOR, "1");
    assert.equal(terminalRuntimeEnv(undefined, "codex-cli").CLAUDE_CODE_TMUX_TRUECOLOR, undefined);
    assert.equal(terminalRuntimeEnv().CLAUDE_CODE_TMUX_TRUECOLOR, undefined);
    assert.equal(process.env.CLAUDE_CODE_TMUX_TRUECOLOR, undefined);
    assert.equal(
      terminalRuntimeEnv({ CLAUDE_CODE_TMUX_TRUECOLOR: "0" }, "claude-code")
        .CLAUDE_CODE_TMUX_TRUECOLOR,
      "0",
    );
    process.env.CLAUDE_CODE_TMUX_TRUECOLOR = "0";
    assert.equal(terminalRuntimeEnv(undefined, "claude-code").CLAUDE_CODE_TMUX_TRUECOLOR, "0");
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_TMUX_TRUECOLOR;
    else process.env.CLAUDE_CODE_TMUX_TRUECOLOR = previous;
  }
});

test("agent PTYs inherit only their selected provider authentication", () => {
  const previousOpenAi = process.env.OPENAI_API_KEY;
  const previousAnthropic = process.env.ANTHROPIC_API_KEY;
  const previousClaudeOauth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const previousClaudeAuthMode = process.env.AGENT_CANVAS_CLAUDE_AUTH_MODE;
  process.env.OPENAI_API_KEY = "openai-canary";
  process.env.ANTHROPIC_API_KEY = "anthropic-canary";
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "claude-oauth-canary";
  delete process.env.AGENT_CANVAS_CLAUDE_AUTH_MODE;
  try {
    const codex = terminalRuntimeEnv(undefined, "codex-cli");
    assert.equal(codex.OPENAI_API_KEY, "openai-canary");
    assert.equal(codex.ANTHROPIC_API_KEY, undefined);
    assert.equal(codex.CLAUDE_CODE_OAUTH_TOKEN, undefined);

    const claude = terminalRuntimeEnv(undefined, "claude-code");
    assert.equal(claude.ANTHROPIC_API_KEY, "anthropic-canary");
    assert.equal(claude.CLAUDE_CODE_OAUTH_TOKEN, "claude-oauth-canary");
    assert.equal(claude.OPENAI_API_KEY, undefined);

    process.env.AGENT_CANVAS_CLAUDE_AUTH_MODE = "default";
    const defaultClaude = terminalRuntimeEnv(undefined, "claude-code");
    assert.equal(defaultClaude.ANTHROPIC_API_KEY, undefined);
    assert.equal(defaultClaude.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(defaultClaude.OPENAI_API_KEY, undefined);
  } finally {
    if (previousOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousOpenAi;
    if (previousAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousAnthropic;
    if (previousClaudeOauth === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = previousClaudeOauth;
    if (previousClaudeAuthMode === undefined) delete process.env.AGENT_CANVAS_CLAUDE_AUTH_MODE;
    else process.env.AGENT_CANVAS_CLAUDE_AUTH_MODE = previousClaudeAuthMode;
  }
});

/**
 * Regression: a daemon launched from inside a Claude Code session must not pass
 * its own session-identity markers to the sessions it launches. Claude Code
 * reacts to `CLAUDE_CODE_CHILD_SESSION` by disabling transcript saving, which
 * silently removes every assistant message from the canonical event stream —
 * tool calls and turn boundaries keep arriving from the hook log, so the
 * failure looks like "the session said nothing" rather than like a fault.
 * Confirmed live: three consecutive PTY turn reports read `toolCalls: 1,
 * chars: 0` with no transcript file written at all.
 */
const CLAUDE_SESSION_IDENTITY_MARKERS = [
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_BRIDGE_SESSION_ID",
  "CLAUDE_CODE_AGENT",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
];

test("terminalRuntimeEnv drops Claude Code session-identity markers from the ambient env", () => {
  const saved = new Map(
    CLAUDE_SESSION_IDENTITY_MARKERS.map((key) => [key, process.env[key]] as const),
  );
  for (const key of CLAUDE_SESSION_IDENTITY_MARKERS) process.env[key] = `ambient-${key}`;
  try {
    const env = terminalRuntimeEnv({}, "claude-code");
    for (const key of CLAUDE_SESSION_IDENTITY_MARKERS) {
      assert.equal(env[key], undefined, `${key} must not reach the launched session`);
    }
    // The sanitization must not take the rest of the environment with it.
    assert.equal(env.TERM, "xterm-256color");
    assert.ok(env.PATH);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("terminalRuntimeEnv drops a session-identity marker passed as an explicit override", () => {
  const env = terminalRuntimeEnv({ CLAUDE_CODE_CHILD_SESSION: "1" }, "claude-code");
  assert.equal(env.CLAUDE_CODE_CHILD_SESSION, undefined);
});

test("Claude PTYs default to fullscreen while honoring explicit renderer choices", () => {
  const previous = process.env.CLAUDE_CODE_NO_FLICKER;
  delete process.env.CLAUDE_CODE_NO_FLICKER;
  try {
    assert.equal(terminalRuntimeEnv(undefined, "claude-code").CLAUDE_CODE_NO_FLICKER, "1");
    assert.equal(terminalRuntimeEnv(undefined, "codex-cli").CLAUDE_CODE_NO_FLICKER, undefined);
    assert.equal(terminalRuntimeEnv().CLAUDE_CODE_NO_FLICKER, undefined);
    assert.equal(process.env.CLAUDE_CODE_NO_FLICKER, undefined);
    assert.equal(
      terminalRuntimeEnv({ CLAUDE_CODE_NO_FLICKER: "0" }, "claude-code").CLAUDE_CODE_NO_FLICKER,
      "0",
    );
    assert.equal(
      terminalRuntimeEnv({ CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: "1" }, "claude-code")
        .CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN,
      "1",
    );
    process.env.CLAUDE_CODE_NO_FLICKER = "0";
    assert.equal(terminalRuntimeEnv(undefined, "claude-code").CLAUDE_CODE_NO_FLICKER, "0");
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER;
    else process.env.CLAUDE_CODE_NO_FLICKER = previous;
  }
});

test("Claude PTYs bypass Fermat display rewriting while preserving explicit preferences", () => {
  const keys = ["FERMAT_DISPLAY_DISABLED", "FILETOFISH_DISPLAY_DISABLED"] as const;
  const previous = keys.map((key) => process.env[key]);
  for (const key of keys) delete process.env[key];
  try {
    assert.equal(terminalRuntimeEnv(undefined, "claude-code").FERMAT_DISPLAY_DISABLED, "1");
    assert.equal(terminalRuntimeEnv(undefined, "codex-cli").FERMAT_DISPLAY_DISABLED, undefined);
    assert.equal(terminalRuntimeEnv().FERMAT_DISPLAY_DISABLED, undefined);
    assert.equal(process.env.FERMAT_DISPLAY_DISABLED, undefined);
    assert.equal(
      terminalRuntimeEnv({ FERMAT_DISPLAY_DISABLED: "0" }, "claude-code").FERMAT_DISPLAY_DISABLED,
      "0",
    );
    assert.equal(
      terminalRuntimeEnv({ FILETOFISH_DISPLAY_DISABLED: "0" }, "claude-code")
        .FERMAT_DISPLAY_DISABLED,
      "0",
    );
    assert.equal(
      terminalRuntimeEnv(
        { FERMAT_DISPLAY_DISABLED: "1", FILETOFISH_DISPLAY_DISABLED: "0" },
        "claude-code",
      ).FERMAT_DISPLAY_DISABLED,
      "1",
    );
    process.env.FILETOFISH_DISPLAY_DISABLED = "0";
    assert.equal(terminalRuntimeEnv(undefined, "claude-code").FERMAT_DISPLAY_DISABLED, "0");
    process.env.FERMAT_DISPLAY_DISABLED = "1";
    assert.equal(terminalRuntimeEnv(undefined, "claude-code").FERMAT_DISPLAY_DISABLED, "1");
  } finally {
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
});
