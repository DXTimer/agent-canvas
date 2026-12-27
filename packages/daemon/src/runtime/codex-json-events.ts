import { objectField, stringField } from "./record-fields";

/**
 * The provider-native decomposition of a Codex JSON event. `classifyCodexJsonEvent`
 * is the one place a raw Codex JSON payload is decomposed into these parts; the
 * canonical `RuntimeEvent` mapper (`mapCodexJsonEvent`) consumes them, so the
 * field-picking logic is defined exactly once and never forked.
 */
export type CodexEventParts = {
  eventType: string;
  item: Record<string, unknown>;
  itemType: string;
  status: string;
  text: string;
};

export function classifyCodexJsonEvent(event: Record<string, unknown>): CodexEventParts {
  const eventType = stringField(event, "type") || stringField(event, "event") || "event";
  const item = objectField(event, "item") ?? objectField(event, "payload") ?? event;
  const itemType = stringField(item, "type") || stringField(item, "kind");
  const status = stringField(event, "status") || stringField(item, "status");
  const text = extractCodexText(event) || extractCodexText(item);
  return { eventType, item, itemType, status, text };
}

function extractCodexText(value: Record<string, unknown>) {
  for (const key of ["text", "message", "content", "output", "final_message"]) {
    const field = value[key];
    if (typeof field === "string" && field.trim()) return field.trim();
  }
  return "";
}

export function codexCommandText(value: Record<string, unknown>) {
  const command = value.command;
  if (typeof command === "string") return command;
  if (Array.isArray(command)) return command.map((part) => String(part)).join(" ");
  return stringField(value, "cmd");
}
