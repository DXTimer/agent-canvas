import { runtimeDiagnostic, type EmitRuntimeFact } from "./provider-runtime/runtime-facts";
import type {
  FilesystemContextRecord,
  SessionLaunchOptions,
  SessionRecord,
  ProviderInstanceRecord,
  ProviderSessionBinding,
  ClaudeRuntimeIdentity,
  ProviderRuntimeGenerationExpectation,
} from "@agent-canvas/shared";
import { existsSync } from "node:fs";
import { prepareClaudeRuntime } from "./provider-runtime/claude/claude-runtime-context";
import {
  assertClaudeRuntimeIdentity,
  claudeBindingIdentity,
  ClaudeConfigurationError,
} from "./provider-runtime/claude/claude-profile-config";
import {
  createTerminalBackend,
  terminalBackendKind,
  type LiveTerminalBackend,
} from "../terminal/backends";
import { claudePtyArgs, terminalRuntimeEnv } from "../terminal/runtime-args";
import type { SessionLibraryOverlayRuntime } from "./session-library-overlay";
import { attachClaudeBackgroundSession } from "./discovery/claude-background-attach-runner";

export type ClaudePtyRuntimeFiles = {
  sessionRuntimeDir: string;
  hookLog: string;
  settingsPath: string;
};

export type ClaudePtySessionRunnerActions = {
  updateSessionAdapterSessionId(sessionId: string, adapterSessionId: string): void;
  emitRuntimeEvent: EmitRuntimeFact;
  createClaudeRuntimeFiles(session: SessionRecord, runLabel?: string): ClaudePtyRuntimeFiles;
  registerClaudeTerminal(
    session: SessionRecord,
    term: LiveTerminalBackend,
    runtimeFiles: ClaudePtyRuntimeFiles,
    connect: { summary: string; raw: Record<string, unknown> },
  ): void;
  libraryOverlayFor?(session: SessionRecord): SessionLibraryOverlayRuntime | undefined;
  profileFor(session: SessionRecord): ProviderInstanceRecord;
  bindingFor?(sessionId: string): ProviderSessionBinding | undefined;
  persistRuntimeIdentity?(
    sessionId: string,
    identity: ClaudeRuntimeIdentity,
    expected?: ProviderRuntimeGenerationExpectation,
  ): void | Promise<void>;
  createTerminal?: typeof createTerminalBackend;
  runtimeGenerationId?(sessionId: string): string | undefined;
};

export function createClaudePtySessionRunner(actions: ClaudePtySessionRunnerActions) {
  const startClaudePtySession = async (
    session: SessionRecord,
    context: FilesystemContextRecord,
    options: {
      prompt?: string;
      resumeId?: string;
      fork?: boolean;
      launchOptions?: SessionLaunchOptions;
    } = {},
  ) => {
    if (session.externalClaudeBackground && !options.fork) {
      return attachClaudeBackgroundSession(actions, session, context);
    }
    const previousBinding = actions.bindingFor?.(session.id);
    const runtimeGenerationId = actions.runtimeGenerationId?.(session.id);
    const isCurrentLaunch = () =>
      !runtimeGenerationId || actions.runtimeGenerationId?.(session.id) === runtimeGenerationId;
    const overlay = actions.libraryOverlayFor?.(session);
    const warnings: string[] = [];
    let runtime: ReturnType<typeof prepareClaudeRuntime>;
    try {
      runtime = prepareClaudeRuntime({
        instance: actions.profileFor(session),
        cwd: context.path,
        overlay: overlay?.processEnv,
        onWarning: (warning) => {
          warnings.push(warning);
        },
      });
      assertClaudeRuntimeIdentity(
        claudeBindingIdentity(previousBinding?.runtimePayload?.claudeRuntime),
        runtime.identity,
      );
    } catch (error) {
      await actions.emitRuntimeEvent(
        session.id,
        runtimeDiagnostic(
          error instanceof ClaudeConfigurationError
            ? error.message
            : "Could not resolve the selected Claude profile.",
          {
            level: "error",
            code: error instanceof ClaudeConfigurationError ? error.code : "invalid_configuration",
          },
          true,
        ),
      );
      return;
    }
    const claudePath = runtime.identity.executable!;
    for (const warning of warnings)
      await actions.emitRuntimeEvent(
        session.id,
        runtimeDiagnostic("Project mise environment unavailable.", {
          level: "warning",
          body: warning,
        }),
      );

    if (!isCurrentLaunch()) return;
    // A workspace can be deleted while its session record lives on — a worktree
    // removed by hand outlives the row that points at it. Launching into a
    // missing `cwd` fails inside the spawn, where the OS blames the binary it
    // was asked to run rather than the directory it could not enter, so the
    // check belongs here where the real reason is still known.
    if (!existsSync(context.path)) {
      await actions.emitRuntimeEvent(
        session.id,
        runtimeDiagnostic(
          "Session workspace no longer exists.",
          {
            level: "error",
            body: `${context.path} is gone, so Claude Code has no directory to run in.`,
            raw: { source: "workspace-preflight", contextId: context.id, cwd: context.path },
          },
          true,
        ),
      );
      return;
    }

    await actions.emitRuntimeEvent(
      session.id,
      runtimeDiagnostic(
        options.fork
          ? "Forking Claude Code through a PTY adapter."
          : options.resumeId
            ? "Resuming Claude Code through a PTY adapter."
            : "Launching Claude Code through a PTY adapter.",
        {
          body: options.resumeId
            ? `claude --resume ${options.resumeId}${options.fork ? " --fork-session" : ""}`
            : "This path intentionally avoids Claude print mode.",
        },
        false,
      ),
    );

    if (!isCurrentLaunch()) return;
    const runtimeFiles = actions.createClaudeRuntimeFiles(
      session,
      options.resumeId ? `resume-${Date.now()}` : undefined,
    );
    const claudeArgs = claudePtyArgs(session, runtimeFiles.settingsPath, {
      ...options,
      pluginDir: overlay?.claudePluginDir,
    });
    if (!options.resumeId || options.fork) {
      actions.updateSessionAdapterSessionId(session.id, session.adapterSessionId ?? session.id);
    }

    let term: LiveTerminalBackend;
    try {
      await actions.persistRuntimeIdentity?.(
        session.id,
        Object.freeze({
          ...runtime.identity,
          ...(runtimeGenerationId ? { runtimeGenerationId } : {}),
        }),
        {
          runtimeGenerationId: previousBinding?.runtimePayload?.claudeRuntime?.runtimeGenerationId,
        },
      );
      if (!isCurrentLaunch()) return;
      term = (actions.createTerminal ?? createTerminalBackend)(session.id, claudePath, claudeArgs, {
        cols: 120,
        rows: 36,
        cwd: context.path,
        env: terminalRuntimeEnv(
          undefined,
          "claude-code",
          context.path,
          undefined,
          runtime.environment,
        ),
      });
    } catch (error) {
      if (!isCurrentLaunch()) return;
      await actions.emitRuntimeEvent(
        session.id,
        runtimeDiagnostic(
          "Claude Code terminal backend failed to start.",
          {
            level: "error",
            code: error instanceof ClaudeConfigurationError ? error.code : "provider_unavailable",
            body: error instanceof Error ? error.message : String(error),
            raw: {
              source: "terminal-backend",
              backend: terminalBackendKind,
              command: claudePath,
              args: claudeArgs,
              cwd: context.path,
            },
          },
          true,
        ),
      );
      return;
    }

    actions.registerClaudeTerminal(session, term, runtimeFiles, {
      summary: "Claude Code terminal backend connected.",
      raw: {
        source: term.source,
        backend: terminalBackendKind,
        command: claudePath,
        args: claudeArgs,
        cwd: context.path,
      },
    });
  };

  return { startClaudePtySession };
}
