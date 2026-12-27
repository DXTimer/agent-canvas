import { execFile } from "node:child_process";
import { promisify, isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
const execute = promisify(execFile);
export async function claudeHistoryCommand<T>(
  method: "getSessionMessages" | "forkSession",
  sessionId: string,
  options: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<T> {
  const worker = import.meta.url.includes("$bunfs")
    ? ["__claude-history"]
    : [fileURLToPath(new URL("./claude-history-worker.ts", import.meta.url))];
  const { stdout } = await execute(
    process.execPath,
    [...worker, method, sessionId, Buffer.from(JSON.stringify(options)).toString("base64")],
    { env, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as T;
}
export function claudeHumanTurn(message: SessionMessage): boolean {
  if (message.type !== "user" || message.parent_tool_use_id) return false;
  const content = (message.message as { content?: unknown })?.content;
  return (
    typeof content === "string" ||
    (Array.isArray(content) &&
      content.some(
        (part) => part && typeof part === "object" && "type" in part && part.type !== "tool_result",
      ))
  );
}
export function mapClaudeFork(
  source: SessionMessage[],
  fork: SessionMessage[],
  aliases: Record<string, string>,
): Record<string, string> {
  const before = source.filter((message) => message.type !== "system"),
    after = fork.filter((message) => message.type !== "system");
  // Order and full native message equality validate correspondence. Never text-deduplicate.
  if (
    before.length !== after.length ||
    before.some(
      (message, index) =>
        message.type !== after[index]!.type ||
        !isDeepStrictEqual(message.message, after[index]!.message),
    )
  )
    throw new Error(
      "Claude fork did not preserve the exact retained native conversation; rewind outcome is uncertain.",
    );
  return Object.fromEntries(
    after.map((message, index) => [
      message.uuid,
      aliases[before[index]!.uuid] ?? before[index]!.uuid,
    ]),
  );
}
