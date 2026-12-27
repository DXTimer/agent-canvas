import type { ProviderTransport } from "@agent-canvas/shared";
import type {
  SessionCheckpointRelocator,
  SessionRelocationAdapterContext,
} from "./relocation-adapters";

export function createRoutedSessionCheckpointRelocator(options: {
  transportFor: (context: SessionRelocationAdapterContext) => ProviderTransport | undefined;
  codex: SessionCheckpointRelocator;
  claude: SessionCheckpointRelocator;
}): SessionCheckpointRelocator {
  const adapter = (context: SessionRelocationAdapterContext): SessionCheckpointRelocator => {
    const transport = options.transportFor(context);
    if (transport === "claude-sdk" || transport === "claude-pty") return options.claude;
    if (transport === "codex-app-server" || transport === "codex-pty") {
      return options.codex;
    }
    throw new Error(`Session transport ${transport ?? "unknown"} has no relocation adapter.`);
  };
  return {
    preflight: (context) => adapter(context).preflight(context),
    preflightTarget: (context) => adapter(context).preflightTarget?.(context) ?? Promise.resolve(),
    quiesce: (context) => adapter(context).quiesce(context),
    snapshot: (context) => adapter(context).snapshot(context),
    exportCheckpoint: (context) => {
      const selected = adapter(context);
      if (!selected.exportCheckpoint) {
        throw new Error("Session provider has no cross-host checkpoint export.");
      }
      return selected.exportCheckpoint(context);
    },
    stageCheckpoint: (context, transfer) => {
      const selected = adapter(context);
      if (!selected.stageCheckpoint) {
        throw new Error("Session provider has no cross-host checkpoint staging.");
      }
      return selected.stageCheckpoint(context, transfer);
    },
    importCheckpoint: (context) => adapter(context).importCheckpoint(context),
    validate: (context) => adapter(context).validate(context),
    activateTarget: (context) => adapter(context).activateTarget(context),
    rollbackTarget: (context) => adapter(context).rollbackTarget(context),
    cleanupTarget: (context) => adapter(context).cleanupTarget?.(context) ?? Promise.resolve(),
    resumeSource: (context) => adapter(context).resumeSource(context),
    cleanupSource: (context) => adapter(context).cleanupSource(context),
  };
}
