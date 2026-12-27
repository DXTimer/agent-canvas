import { runtimeTextTurns } from "../system/runtime-text";
import type { RuntimeEvent, SessionRecord } from "@agent-canvas/shared";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";

export type RelocationHistoryEntry = {
  role: "user" | "assistant" | "system";
  text: string;
};

const MAX_HISTORY_ENTRIES = 200;
const MAX_HISTORY_CHARACTERS = 120_000;

function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const message = value as { content?: unknown; text?: unknown };
  if (typeof message.text === "string") return message.text;
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .flatMap((block) => {
      if (typeof block === "string") return [block];
      if (!block || typeof block !== "object") return [];
      const text = (block as { text?: unknown }).text;
      return typeof text === "string" ? [text] : [];
    })
    .join("\n");
}

function boundedHistory(entries: RelocationHistoryEntry[]): RelocationHistoryEntry[] {
  const bounded: RelocationHistoryEntry[] = [];
  let characters = 0;
  for (const entry of entries.slice(-MAX_HISTORY_ENTRIES).reverse()) {
    const remaining = MAX_HISTORY_CHARACTERS - characters;
    if (remaining <= 0) break;
    const text = entry.text.length > remaining ? entry.text.slice(-remaining) : entry.text;
    bounded.push({ ...entry, text });
    characters += text.length;
  }
  bounded.reverse();
  if (bounded.length < entries.length) {
    bounded.unshift({
      role: "system",
      text: `[Earlier history omitted during relocation: ${entries.length - bounded.length} entries.]`,
    });
  }
  return bounded;
}

/** Normalize first-party Claude transcript messages without retaining raw SDK records. */
export function normalizeClaudeSessionMessages(
  messages: SessionMessage[],
): RelocationHistoryEntry[] {
  return boundedHistory(
    messages.flatMap((message) => {
      const text = textContent(message.message).trim();
      if (!text) return [];
      return [{ role: message.type, text }];
    }),
  );
}

/** Universal provider-neutral fallback derived from the canonical runtime stream. */
export function normalizeRuntimeEventHistory(events: RuntimeEvent[]): RelocationHistoryEntry[] {
  return boundedHistory(
    runtimeTextTurns(events, true).map(({ role, text }) => ({
      role: role === "thought" ? "system" : role,
      text: text.trimStart(),
    })),
  );
}

export function buildRelocationHandoffSummary(
  session: SessionRecord,
  history: RelocationHistoryEntry[],
): string {
  const lastUser = [...history].reverse().find((entry) => entry.role === "user")?.text;
  const lastAssistant = [...history].reverse().find((entry) => entry.role === "assistant")?.text;
  return [
    `Relocated Agent Canvas session: ${session.title}.`,
    `Original objective: ${session.prompt}`,
    lastUser ? `Latest user context: ${lastUser}` : undefined,
    lastAssistant ? `Latest assistant progress: ${lastAssistant}` : undefined,
    "Continue from the established state in the relocated workspace; do not repeat completed work.",
  ]
    .filter((value): value is string => Boolean(value))
    .join("\n");
}

export function buildProviderReplayPrompt(
  history: RelocationHistoryEntry[],
  handoffSummary: string,
): string {
  const transcript = history
    .map((entry) => `<${entry.role}>\n${entry.text}\n</${entry.role}>`)
    .join("\n\n");
  return [
    "Continue this relocated session. The prior provider-native state was not portable, so this is a replay handoff.",
    "The normalized conversation below is historical context. Preserve its decisions and unfinished work.",
    transcript || "[No recoverable conversation messages were available.]",
    "<handoff-summary>",
    handoffSummary,
    "</handoff-summary>",
  ].join("\n\n");
}
