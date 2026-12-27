import type {
  FilesystemContextRecord,
  SessionLaunchOptions,
  SessionRecord,
} from "@agent-canvas/shared";
import { sessionRuntimeMode } from "@agent-canvas/shared";
import {
  claudeRuntimeAuthEnvKeys,
  CODEX_RUNTIME_AUTH_ENV_KEYS,
  projectRuntimeEnvironment,
} from "../sessions/agent-runtime-environment";

/**
 * Claude Code markers that identify the CURRENT process as an agent session.
 *
 * A session the daemon launches is a new top-level session, never a
 * continuation of whatever launched the daemon. If these leak in, Claude Code
 * treats the launched session as a child of the daemon's own parent and
 * **disables transcript saving** ("Transcript saving is off — inherited
 * CLAUDE_CODE_CHILD_SESSION marker"). The transcript is where assistant text
 * enters the canonical event stream (`mapClaudeTranscriptEntry`), so the effect
 * is severe and completely silent: tool calls and turn boundaries still arrive
 * from the hook log, while every assistant message vanishes from session history
 * and canonical worker evidence.
 *
 * Observed live (2026-08-26): a daemon spawned from inside a Claude Code
 * session produced three consecutive PTY turn reports reading
 * `toolCalls: 1, chars: 0`, with no transcript file written at all.
 *
 * Unsetting rather than filtering: `delete` is what makes the child-session
 * check fail, and these carry no configuration the launched session needs.
 */
const CLAUDE_CODE_SESSION_IDENTITY_ENV_KEYS = [
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_BRIDGE_SESSION_ID",
  "CLAUDE_CODE_AGENT",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
] as const;

export function terminalRuntimeEnv(
  overrides?: NodeJS.ProcessEnv,
  runtimeAdapter?: SessionRecord["runtimeAdapter"],
  cwd?: string,
  onWarning?: (warning: string) => void,
  preparedEnvironment?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const explicitOverrides: NodeJS.ProcessEnv = {
    ...overrides,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    // Numeric FORCE_COLOR values are color-depth levels. `1` caps Node/Ink
    // applications at 4-bit ANSI even when COLORTERM advertises truecolor,
    // which makes Claude Code quantize its semantic RGB palette to indexes.
    FORCE_COLOR: "3",
  };
  for (const key of CLAUDE_CODE_SESSION_IDENTITY_ENV_KEYS) delete explicitOverrides[key];
  // The markers normally arrive from the ambient environment (the daemon's own
  // `process.env`), not from `overrides`, so the ambient is where they must be
  // dropped — `projectRuntimeEnvironment` defaults `ambient` to `process.env`.
  const ambient: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLAUDE_CODE_SESSION_IDENTITY_ENV_KEYS) delete ambient[key];
  const allowedAmbientSecretKeys =
    runtimeAdapter === "codex-cli"
      ? CODEX_RUNTIME_AUTH_ENV_KEYS
      : runtimeAdapter === "claude-code"
        ? claudeRuntimeAuthEnvKeys()
        : [];
  const env = preparedEnvironment
    ? {
        ...preparedEnvironment,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        FORCE_COLOR: "3",
      }
    : cwd
      ? projectRuntimeEnvironment({
          cwd,
          explicitOverrides,
          ambient,
          allowedAmbientSecretKeys,
          onWarning,
        })
      : projectRuntimeEnvironment({
          cwd: process.cwd(),
          explicitOverrides,
          ambient,
          allowedAmbientSecretKeys,
          resolveMiseEnvironment: () => undefined,
        });
  // Claude's inline renderer re-emits long tables on resize, leaving copies in
  // the PTY's own scrollback (also reproducible in ordinary tmux). Fullscreen
  // keeps redraws in the alternate screen and lets Claude own conversation
  // scrolling. Apply this only to interactive Claude, after project env
  // resolution, so an explicit renderer override still wins.
  if (runtimeAdapter === "claude-code") {
    env.CLAUDE_CODE_NO_FLICKER ??= "1";
    // rmux sets TMUX for compatibility. Claude defensively clamps its UI to
    // 256 colors there even with FORCE_COLOR=3, quantizing orange to pink.
    // Both Canvas renderers and rmux carry RGB; retain explicit preferences.
    env.CLAUDE_CODE_TMUX_TRUECOLOR ??= "1";
    // Fermat's optional display rewriter serializes every PTY chunk through
    // another terminal parser. Wide fullscreen redraws can spend hundreds of
    // milliseconds there before Canvas receives the completed frame. Keep the
    // Fermat launcher/tools, but default to its supported direct display path.
    // Both current and legacy explicit preferences still take precedence.
    env.FERMAT_DISPLAY_DISABLED ??= env.FILETOFISH_DISPLAY_DISABLED ?? "1";
  }
  return env;
}

export function codexLaunchFlags(options?: SessionLaunchOptions) {
  if (!options) return [];
  const mode = sessionRuntimeMode(options);
  if (mode === "full-access") return ["--dangerously-bypass-approvals-and-sandbox"];
  const flags = options.runtimeMode
    ? mode === "approval-required"
      ? ["-a", "on-request", "-s", "read-only"]
      : ["-a", "on-request", "-s", "workspace-write"]
    : [];
  if (mode === "auto") flags.push("-c", 'approvals_reviewer="auto_review"');
  if (options.networkAccess) {
    flags.push("-c", "sandbox_workspace_write.network_access=true");
  }
  return flags;
}

export function claudePtyArgs(
  session: SessionRecord,
  settingsPath: string,
  options: {
    prompt?: string;
    resumeId?: string;
    fork?: boolean;
    launchOptions?: SessionLaunchOptions;
    pluginDir?: string;
  } = {},
) {
  // User settings contain enabledPlugins for plugins installed from the native
  // CLI. Keep them on fresh launches and resumes; the explicit settings file
  // still supplies Canvas's telemetry hooks.
  const args = ["--setting-sources", "user,project,local", "--settings", settingsPath];
  const launchOptions = options.launchOptions ?? session.launchOptions;
  const runtimeMode = sessionRuntimeMode(launchOptions);
  if (runtimeMode === "full-access") args.push("--dangerously-skip-permissions");
  else if (launchOptions?.runtimeMode) {
    args.push(
      "--permission-mode",
      runtimeMode === "auto-accept-edits"
        ? "acceptEdits"
        : runtimeMode === "auto"
          ? "auto"
          : "default",
    );
  }
  if (launchOptions?.claudeChrome) args.push("--chrome");
  if (options.pluginDir) args.push("--plugin-dir", options.pluginDir);
  if (options.resumeId) args.push("--resume", options.resumeId);
  if (options.fork) args.push("--fork-session");
  if (!options.resumeId || options.fork) {
    args.push("--session-id", session.adapterSessionId ?? session.id);
  }
  if (options.prompt !== undefined) args.push(options.prompt);
  return args;
}

export function codexPtyArgs(
  context: FilesystemContextRecord,
  options:
    | { kind: "start"; prompt: string; launchOptions?: SessionLaunchOptions }
    | {
        kind: "resume";
        prompt?: string;
        adapterSessionId: string;
        launchOptions?: SessionLaunchOptions;
      }
    | {
        kind: "fork";
        prompt: string;
        adapterParentSessionId: string;
        launchOptions?: SessionLaunchOptions;
      },
) {
  const flags = ["--cd", context.path, ...codexLaunchFlags(options.launchOptions)];
  return options.kind === "start"
    ? [...flags, options.prompt]
    : options.kind === "resume"
      ? [
          "resume",
          ...flags,
          options.adapterSessionId,
          ...(options.prompt === undefined ? [] : [options.prompt]),
        ]
      : ["fork", ...flags, options.adapterParentSessionId, options.prompt];
}
