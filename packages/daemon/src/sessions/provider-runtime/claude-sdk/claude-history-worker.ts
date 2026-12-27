import { getSessionMessages, forkSession } from "@anthropic-ai/claude-agent-sdk";
/** Isolated SDK history helpers: their config-directory lookup reads process.env. */
export async function runClaudeHistoryWorker(args: string[]): Promise<void> {
  const [method, sessionId, encoded] = args;
  if (!sessionId || !/^[0-9a-f-]{36}$/i.test(sessionId) || !encoded || encoded.length > 32768)
    throw new Error("Invalid Claude history worker arguments.");
  const options = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw new Error("Invalid Claude history options.");
  const result =
    method === "getSessionMessages"
      ? await getSessionMessages(sessionId, options)
      : method === "forkSession"
        ? await forkSession(sessionId, options)
        : (() => {
            throw new Error("Unsupported Claude history method.");
          })();
  process.stdout.write(JSON.stringify(result));
}
if (import.meta.main)
  await runClaudeHistoryWorker(process.argv.slice(2)).catch((error) => {
    process.stderr.write(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
