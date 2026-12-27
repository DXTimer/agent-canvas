import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { SessionRecord } from "@agent-canvas/shared";
import { commandPath } from "../../system/commands";
import { httpError } from "../../http";
import { CLAUDE_BACKGROUND_ID } from "./claude-discovery-adoption";
import {
  readClaudeAgents,
  readClaudeRegistry,
  claudeProfileEnvironment,
} from "./claude-telemetry-readers";

const execFileAsync = promisify(execFile);

/** Killing `claude attach` only closes its terminal; stop the underlying worker explicitly. */
export async function stopClaudeBackgroundSession(session: SessionRecord) {
  const target = session.externalClaudeBackground;
  if (!target) return;
  const command = commandPath("claude");
  if (!command || !CLAUDE_BACKGROUND_ID.test(target.backgroundId) || !session.adapterSessionId) {
    throw httpError(
      409,
      "Claude background-session identity is unavailable; refresh discovery before stopping.",
    );
  }
  const rows = await readClaudeAgents({ configDir: target.configDir, command });
  const row = rows.find(
    (candidate) =>
      candidate.backgroundId === target.backgroundId && candidate.kind === "background",
  );
  if (!row || row.nativeSessionId !== session.adapterSessionId) {
    throw httpError(
      409,
      "Claude no longer exposes the expected background session; Canvas has not stopped another process.",
    );
  }
  await execFileAsync(command, ["stop", target.backgroundId], {
    env: claudeProfileEnvironment({ configDir: target.configDir }),
    timeout: 15_000,
    maxBuffer: 512 * 1024,
  }).catch(() => {
    throw httpError(502, "Claude did not confirm stopping the background session.");
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    const [after, registry] = await Promise.all([
      readClaudeAgents({ configDir: target.configDir, command }),
      readClaudeRegistry({ configDir: target.configDir }),
    ]);
    const stopped = after.find(
      (candidate) =>
        candidate.backgroundId === target.backgroundId &&
        candidate.nativeSessionId === session.adapterSessionId,
    );
    const processStillLive = registry.some(
      (candidate) =>
        candidate.nativeSessionId === session.adapterSessionId && candidate.processVerified,
    );
    if (
      stopped &&
      ["done", "completed", "failed", "stopped", "cancelled"].includes(stopped.state ?? "") &&
      !processStillLive
    )
      return;
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw httpError(
    502,
    "Claude accepted the stop command but has not yet confirmed the background worker stopped.",
  );
}
