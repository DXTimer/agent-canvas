import type {
  BareRuntimeEvent,
  EventLevel,
  ClaudeConfigurationErrorCode,
} from "@agent-canvas/shared";

export type EmitRuntimeFact = (sessionId: string, event: BareRuntimeEvent) => void | Promise<void>;

/** Diagnostics retain their source wording without inventing a native request. */
export function runtimeDiagnostic(
  summary: string,
  options: {
    level?: EventLevel;
    body?: string;
    raw?: unknown;
    code?: ClaudeConfigurationErrorCode;
  } = {},
  fatal = false,
): BareRuntimeEvent {
  const text = `${summary}${options.body ? ` ${options.body}` : ""}`;
  return fatal
    ? { type: "error", message: text, fatal: true, ...(options.code ? { code: options.code } : {}) }
    : { type: "notice", text, level: options.level };
}
