import { runtimeDiagnostic } from "../provider-runtime/runtime-facts";
import type { FilesystemContextRecord, SessionRecord } from "@agent-canvas/shared";
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { commandPath } from "../../system/commands";
import { createTerminalBackend, terminalBackendKind } from "../../terminal/backends";
import { terminalRuntimeEnv } from "../../terminal/runtime-args";
import type { ClaudePtySessionRunnerActions } from "../claude-pty-session-runner";
import { CLAUDE_BACKGROUND_ID } from "./claude-discovery-adoption";
import { readClaudeAgents, claudeProfileEnvironment } from "./claude-telemetry-readers";

/** Attach through Claude's supported terminal protocol, retaining its existing native session. */
export async function attachClaudeBackgroundSession(
  actions: Pick<
    ClaudePtySessionRunnerActions,
    | "emitRuntimeEvent"
    | "createClaudeRuntimeFiles"
    | "libraryOverlayFor"
    | "registerClaudeTerminal"
    | "updateSessionAdapterSessionId"
  >,
  session: SessionRecord,
  context: FilesystemContextRecord,
) {
  const target = session.externalClaudeBackground;
  if (!target) throw new Error("The external Claude background binding is missing.");
  const fail = async (summary: string) => {
    await actions.emitRuntimeEvent(
      session.id,
      runtimeDiagnostic(summary, { level: "error" }, true),
    );
  };
  if (
    !CLAUDE_BACKGROUND_ID.test(target.backgroundId) ||
    !isAbsolute(target.configDir) ||
    !session.adapterSessionId
  ) {
    await fail("The external Claude background binding is invalid.");
    return;
  }
  const command = commandPath("claude");
  if (!command || !existsSync(context.path)) {
    await fail("The Claude executable or session workspace is no longer available.");
    return;
  }
  try {
    // Revalidate on each resume, including after daemon restarts. A persisted short ID
    // alone is not sufficient proof that it still refers to the intended conversation.
    const rows = await readClaudeAgents({ configDir: target.configDir, command });
    const row = rows.find(
      (candidate) =>
        candidate.backgroundId === target.backgroundId && candidate.kind === "background",
    );
    if (
      !row ||
      row.nativeSessionId !== session.adapterSessionId ||
      !row.cwd ||
      resolve(row.cwd) !== resolve(context.path)
    ) {
      await fail("Claude no longer exposes this background session in its original workspace.");
      return;
    }

    await actions.emitRuntimeEvent(
      session.id,
      runtimeDiagnostic(
        "Attaching the existing Claude background session in Canvas.",
        undefined,
        false,
      ),
    );
    const runtimeFiles = actions.createClaudeRuntimeFiles(session, `attach-${Date.now()}`);
    const overlay = actions.libraryOverlayFor?.(session);
    const args = ["attach", target.backgroundId];
    const term = createTerminalBackend(session.id, command, args, {
      cwd: context.path,
      cols: 120,
      rows: 36,
      env: claudeProfileEnvironment(
        { configDir: target.configDir },
        terminalRuntimeEnv(overlay?.processEnv, "claude-code", context.path),
      ),
    });
    actions.registerClaudeTerminal(session, term, runtimeFiles, {
      summary: "Canvas terminal attached through Claude's background-session interface.",
      raw: {
        source: term.source,
        backend: terminalBackendKind,
        command,
        args,
        cwd: context.path,
        externalBackground: true,
        adapterSessionId: session.adapterSessionId,
      },
    });
  } catch {
    await fail("Claude background-session attachment failed. Refresh discovery before retrying.");
  }
}
