import type { NormalizedEventType } from "@agent-canvas/shared";
import { summarizeConversationText } from "../runtime/conversation-summary";
import { stableId } from "../system/ids";

export function claudeTranscriptEntryKey(
  sessionId: string,
  entry: Record<string, unknown>,
  line: string,
) {
  const uuid = typeof entry.uuid === "string" ? entry.uuid : "";
  const message =
    entry.message && typeof entry.message === "object"
      ? (entry.message as Record<string, unknown>)
      : undefined;
  const messageId = typeof message?.id === "string" ? message.id : "";
  return uuid || messageId || stableId(`claude-transcript:${sessionId}:${line}`);
}

export function normalizeClaudeTranscriptEntry(entry: Record<string, unknown>) {
  if (entry.isMeta === true) return undefined;
  const entryType = typeof entry.type === "string" ? entry.type : "";
  if (entryType !== "user" && entryType !== "assistant") return undefined;

  const message =
    entry.message && typeof entry.message === "object"
      ? (entry.message as Record<string, unknown>)
      : undefined;
  if (!message) return undefined;

  const text = extractClaudeMessageText(message.content);
  if (!text || isClaudeTranscriptChrome(text)) return undefined;

  if (entryType === "user") {
    return {
      type: "message" as NormalizedEventType,
      summary: `User: ${summarizeConversationText(text)}`,
      body: text,
    };
  }

  return {
    type: "message" as NormalizedEventType,
    summary: `Claude: ${summarizeConversationText(text)}`,
    body: text,
  };
}

export function isClaudeNativeFinal(entry: Record<string, unknown>) {
  const message = entry.message as Record<string, unknown> | undefined;
  return (
    entry.type === "assistant" &&
    entry.isApiErrorMessage !== true &&
    message &&
    typeof message.id === "string" &&
    typeof message.model === "string" &&
    message.model !== "<synthetic>" &&
    message.stop_reason === "end_turn"
  );
}

function extractClaudeMessageText(content: unknown) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";

  return content
    .map((item) => {
      if (!item || typeof item !== "object") return "";
      const block = item as Record<string, unknown>;
      if (block.type === "text" && typeof block.text === "string") return block.text;
      if (block.type === "tool_use" && typeof block.name === "string")
        return `[tool: ${block.name}]`;
      return "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

function isClaudeTranscriptChrome(text: string) {
  return (
    text.includes("<local-command-caveat>") ||
    text.includes("<command-name>/exit</command-name>") ||
    text.includes("<local-command-stdout>") ||
    text.trim() === "/exit"
  );
}
