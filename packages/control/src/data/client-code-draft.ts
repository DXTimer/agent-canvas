import { COMPOSER_LIMITS } from "@agent-canvas/shared";
import type { ConversationState, RuntimeEvent } from "@agent-canvas/shared";
import { jsonRequestStatus } from "./client-request";
import { conversationClient } from "./client-conversation";

export class CodeDraftFailure extends Error {
  constructor(message: string, readonly definite = false) { super(message); }
}
export type CodeDraftKind = "commit" | "pull-request";
export type CodeDraft = { title: string; body: string };
export type PendingCodeDraft = { id: string; kind: CodeDraftKind; revision: string; original: CodeDraft };
export function codeDraftAvailable(state: ConversationState) {
  return state.protocolVersion === 1 && state.catalog.capabilities?.structuredInput === true && !state.activeTurnId && !state.recovery && !state.operations?.some((operation) => operation.state !== "confirmed") && !state.submissions.some((submission) => ["queued", "dispatching", "delivery_unknown"].includes(submission.state));
}
export function parseCodeDraft(text: string): CodeDraft {
  const trimmed = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/u, "$1");
  let value: unknown;
  try { value = JSON.parse(trimmed); } catch { throw new CodeDraftFailure("The provider did not return valid draft JSON. Your draft is unchanged; inspect the conversation result.", true); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CodeDraftFailure("The provider returned an invalid draft.", true);
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).some((key) => key !== "title" && key !== "body") || typeof fields.title !== "string" || typeof fields.body !== "string" || !fields.title.trim() || fields.title.length > 250 || fields.body.length > 60000) throw new CodeDraftFailure("The provider returned an invalid title or description. Your draft is unchanged.", true);
  return { title: fields.title.trim(), body: fields.body.trim() };
}
export function completedCodeDraft(events: RuntimeEvent[], turnId: string): CodeDraft | undefined {
  const own = events.filter((event) => event.turnId === turnId && !event.parentThreadId);
  const finish = [...own].reverse().find((event) => event.type === "turn_finished");
  if (!finish || finish.type !== "turn_finished") return;
  if (/interrupt|cancel|error|fail/iu.test(finish.stopReason)) throw new CodeDraftFailure(`Draft generation ended: ${finish.stopReason}. Your draft is unchanged.`, true);
  if (finish.assistantTextSnapshot !== undefined) return parseCodeDraft(finish.assistantTextSnapshot);
  const parts = new Map<string, string>(), seen = new Set<string>();
  for (const [index, event] of own.entries()) {
    if (event.type !== "message_chunk" || event.role !== "assistant" || event.parentToolUseId) continue;
    if (event.eventId && seen.has(event.eventId)) continue;
    if (event.eventId) seen.add(event.eventId);
    const key = event.itemId || event.streamId ? JSON.stringify([event.threadId, event.itemId, event.streamId]) : `legacy:${index}`;
    parts.set(key, event.contentMode === "snapshot" ? event.text : (parts.get(key) ?? "") + event.text);
  }
  return parseCodeDraft([...parts.values()].join(""));
}
export async function submitCodeDraft(sessionId: string, pending: PendingCodeDraft, context: string) {
  let state: ConversationState;
  try { state = await conversationClient.state(sessionId); } catch(error) { throw new CodeDraftFailure(error instanceof Error ? error.message : String(error), true); }
  if (!codeDraftAvailable(state)) throw new CodeDraftFailure("Draft generation requires an idle session with structured input support. Resolve pending conversation work first.", true);
  const prompt = `Write ${pending.kind === "commit" ? "a concise Git commit message" : "a concise pull request title and description"} from the attached immutable changes. Return ONLY a JSON object with exactly two string fields: title and body. Do not use tools, edit files, commit, or publish. Do not claim tests ran without supplied evidence. Existing editable draft: ${JSON.stringify(pending.original)}`;
  const budget = Math.max(0, Math.min(90000, COMPOSER_LIMITS.textCharacters - prompt.length - 2000));
  if (budget < 1000) throw new CodeDraftFailure("The existing draft leaves no room for change context. Shorten it before generation.", true);
  const truncated = context.length > budget;
  return conversationClient.submit(sessionId, {
    text: prompt,
    contexts: [{ id: `code-draft:${pending.id}`, kind: "source", label: `${pending.kind} draft changes${truncated ? " (truncated)" : ""}`, revision: pending.revision, text: context.slice(0, budget) + (truncated ? "\n[Change context truncated; do not infer omitted changes.]" : "") }],
  }, "queue", pending.id).catch((error: unknown) => {
    const status = jsonRequestStatus(error);
    throw new CodeDraftFailure(error instanceof Error ? error.message : String(error), status !== undefined && status >= 400 && status < 500 && status !== 408);
  });
}
export async function waitForCodeDraft(sessionId: string, pending: PendingCodeDraft, signal?: AbortSignal, timeoutMs = 120000): Promise<CodeDraft> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Stopped waiting. Generation remains visible in the conversation; your draft is unchanged.");
    const { submission } = await conversationClient.submission(sessionId, pending.id);
    if (submission && ["failed", "cancelled"].includes(submission.state)) throw new CodeDraftFailure(submission.error || `Draft generation was ${submission.state}. Your draft is unchanged.`, true);
    if (submission?.state === "delivery_unknown") throw new Error("Provider delivery is uncertain. Check the conversation before retrying; your draft is unchanged.");
    if (submission?.providerTurnId) {
      const events: RuntimeEvent[] = [];
      let before: number | undefined;
      for (let page = 0; page < 10; page++) {
        const history = await conversationClient.history(sessionId, before);
        events.unshift(...history.events.map((entry) => entry.event));
        if (history.events.some(({event}) => event.type === "turn_started" && event.turnId === submission.providerTurnId) || !history.hasMore) break;
        before = history.beforeSequence;
      }
      const result = completedCodeDraft(events, submission.providerTurnId);
      if (result) return result;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 700));
  }
  throw new Error("Still waiting for the selected provider. Check generation to retrieve the same submission; your draft is unchanged.");
}
