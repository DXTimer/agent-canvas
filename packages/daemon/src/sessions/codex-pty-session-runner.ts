import { runtimeDiagnostic, type EmitRuntimeFact } from "./provider-runtime/runtime-facts";
import type {
  FilesystemContextRecord,
  SessionLaunchOptions,
  SessionRecord,
} from "@agent-canvas/shared";
import { commandPath } from "../system/commands";
import { leaseCodexRuntime } from "../codex-runtime/processes";
import {
  createTerminalBackend,
  terminalBackendKind,
  type LiveTerminalBackend,
} from "../terminal/backends";
import { createCodexPtyRuntimeFiles } from "../terminal/codex-runtime-files";
import { codexPtyArgs, terminalRuntimeEnv } from "../terminal/runtime-args";
import type { SessionLibraryOverlayRuntime } from "./session-library-overlay";

type CodexPtyRuntimeFiles = {
  sessionRuntimeDir: string;
  runDir: string;
  terminalLog: string;
  codexHome?: string;
};

export type CodexPtySessionOptions =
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
    };

type CodexPtySessionRunnerActions = {
  runtimeDir: string;
  hasLiveTerminalSession(sessionId: string): boolean;
  emitRuntimeEvent: EmitRuntimeFact;
  registerCodexTerminal(
    session: SessionRecord,
    term: LiveTerminalBackend,
    runtimeFiles: CodexPtyRuntimeFiles,
    connect: { summary: string; raw: Record<string, unknown> },
  ): void;
  libraryOverlayFor?(session: SessionRecord): SessionLibraryOverlayRuntime | undefined;
  codexBinaryFor?(session: SessionRecord): string;
};

export function createCodexPtySessionRunner(actions: CodexPtySessionRunnerActions) {
  const startCodexPtySession = async (
    session: SessionRecord,
    context: FilesystemContextRecord,
    options: CodexPtySessionOptions,
  ) => {
    const codexPath = actions.codexBinaryFor?.(session) ?? commandPath("codex");
    if (!codexPath) {
      await actions.emitRuntimeEvent(
        session.id,
        runtimeDiagnostic(
          "Codex CLI is not available on PATH.",
          {
            level: "error",
          },
          true,
        ),
      );
      return;
    }

    if (actions.hasLiveTerminalSession(session.id)) {
      await actions.emitRuntimeEvent(
        session.id,
        runtimeDiagnostic(
          "Codex CLI is already running for this session.",
          {
            level: "warning",
            body: "Wait for the active Codex terminal run to finish before sending another message.",
          },
          false,
        ),
      );
      return;
    }

    const args = codexPtyArgs(context, options);
    await actions.emitRuntimeEvent(
      session.id,
      runtimeDiagnostic(
        options.kind === "fork"
          ? "Forking Codex CLI through a PTY adapter."
          : options.kind === "resume"
            ? "Resuming Codex CLI through a PTY adapter."
            : "Launching Codex CLI through a PTY adapter.",
        {
          body: `${codexPath} ${args.map((arg) => (arg.includes(" ") ? JSON.stringify(arg) : arg)).join(" ")}`,
        },
        false,
      ),
    );

    const runtimeFiles = createCodexPtyRuntimeFiles(
      actions.runtimeDir,
      session,
      `${options.kind}-${Date.now()}`,
    );
    const overlay = actions.libraryOverlayFor?.(session);
    let term: LiveTerminalBackend;
    try {
      term = createTerminalBackend(session.id, codexPath, args, {
        cols: 120,
        rows: 36,
        cwd: context.path,
        env: terminalRuntimeEnv(overlay?.processEnv, "codex-cli", context.path, (warning) =>
          actions.emitRuntimeEvent(
            session.id,
            runtimeDiagnostic(
              "Project mise environment unavailable.",
              {
                level: "warning",
                body: warning,
              },
              false,
            ),
          ),
        ),
      });
    } catch (error) {
      await actions.emitRuntimeEvent(
        session.id,
        runtimeDiagnostic(
          "Codex CLI terminal backend failed to start.",
          {
            level: "error",
            body: error instanceof Error ? error.message : String(error),
            raw: {
              source: "terminal-backend",
              backend: terminalBackendKind,
              command: codexPath,
              args,
              cwd: context.path,
            },
          },
          true,
        ),
      );
      return;
    }

    const lease = leaseCodexRuntime(term, codexPath, session.id);
    term.onExit(lease.release);
    actions.registerCodexTerminal(
      session,
      term,
      { ...runtimeFiles, codexHome: overlay?.processEnv?.CODEX_HOME },
      {
        summary: "Codex CLI terminal backend connected.",
        raw: {
          source: term.source,
          backend: terminalBackendKind,
          command: codexPath,
          args,
          cwd: context.path,
          codexRuntime: lease.identity,
        },
      },
    );
  };

  return { startCodexPtySession };
}
