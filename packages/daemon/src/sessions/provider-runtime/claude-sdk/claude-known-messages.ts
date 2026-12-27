import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
/** Known native messages include intentionally unrendered SDK bookkeeping. */
const types = {
  assistant: true,
  auth_status: true,
  conversation_reset: true,
  prompt_suggestion: true,
  rate_limit_event: true,
  result: true,
  stream_event: true,
  system: true,
  tool_progress: true,
  tool_use_summary: true,
  user: true,
} satisfies Record<SDKMessage["type"], true>;
const system = {
  api_retry: true,
  background_tasks_changed: true,
  commands_changed: true,
  compact_boundary: true,
  control_request_progress: true,
  elicitation_complete: true,
  files_persisted: true,
  hook_progress: true,
  hook_response: true,
  hook_started: true,
  informational: true,
  init: true,
  local_command_output: true,
  memory_recall: true,
  mirror_error: true,
  model_refusal_fallback: true,
  model_refusal_no_fallback: true,
  notification: true,
  permission_denied: true,
  plugin_install: true,
  session_state_changed: true,
  status: true,
  task_notification: true,
  task_progress: true,
  task_started: true,
  task_updated: true,
  thinking_tokens: true,
  worker_shutting_down: true,
} satisfies Record<Extract<SDKMessage, { type: "system" }>["subtype"], true>;
export function isKnownClaudeMessage(message: { type: string; subtype?: string }): boolean {
  return (
    Object.hasOwn(types, message.type) &&
    (message.type !== "system" || Object.hasOwn(system, message.subtype ?? ""))
  );
}
