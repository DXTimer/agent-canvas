import type { FilesystemContextRecord, SessionRecord } from "@agent-canvas/shared";
import type { ProviderService } from "./provider-runtime/provider-service";

type RecoverableStructuredSession = Pick<
  SessionRecord,
  "id" | "contextId" | "transport" | "adapterSessionId" | "status"
> & { providerInstanceId?: string };

export function recoverStructuredProviderSessions(input: {
  sessions: readonly RecoverableStructuredSession[];
  contexts: readonly FilesystemContextRecord[];
  isMaestroSession: (sessionId: string) => boolean;
  getCurrentSession?: (id: string) => (SessionRecord & { providerInstanceId?: string }) | undefined;
  resume: ProviderService["resume"];
  reportError?: (message: string, error?: unknown) => void;
}): number {
  const contextsById = new Map(input.contexts.map((context) => [context.id, context]));
  let resumed = 0;
  for (const snapshot of input.sessions) {
    const session = input.getCurrentSession ? input.getCurrentSession(snapshot.id) : snapshot;
    // A stop, ownership switch, or native-ID change after the startup snapshot
    // supersedes recovery. Newly created sessions are not in this snapshot.
    if (
      !session ||
      session.adapterSessionId !== snapshot.adapterSessionId ||
      session.providerInstanceId !== snapshot.providerInstanceId ||
      session.transport !== snapshot.transport
    )
      continue;
    if (
      !["codex-app-server", "claude-sdk", "opencode-sdk"].includes(session.transport ?? "") ||
      !session.adapterSessionId ||
      !["starting", "running", "needs_attention"].includes(session.status) ||
      // Maestro owns conversation recovery and issues fresh credentials. Its saved
      // Codex threads must never resume through the worker recovery path.
      input.isMaestroSession(session.id)
    )
      continue;
    const context = contextsById.get(session.contextId);
    if (!context) {
      input.reportError?.(
        `Structured session ${session.id} cannot resume: context is unavailable.`,
      );
      continue;
    }
    try {
      const result = input.resume(session as SessionRecord, context);
      if (result instanceof Promise)
        void result.catch((error) =>
          input.reportError?.(
            `Structured session ${session.id} resume after daemon restart failed.`,
            error,
          ),
        );
      resumed += 1;
    } catch (error) {
      input.reportError?.(
        `Structured session ${session.id} resume after daemon restart failed.`,
        error,
      );
    }
  }
  return resumed;
}
