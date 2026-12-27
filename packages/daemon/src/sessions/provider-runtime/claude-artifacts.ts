import type { ClaudeArtifactInput, ClaudeArtifactOutput, RuntimeEvent } from "@agent-canvas/shared";

const ARTIFACT_TOOL_NAME = "Artifact";

/**
 * Decode Claude's native Artifact tool input at either adapter boundary: the
 * Agent SDK tool_use block or the Claude Code Pre/PostToolUse hook payload.
 */
export function claudeArtifactInput(value: unknown): ClaudeArtifactInput | undefined {
  if (
    !isRecord(value) ||
    typeof value.file_path !== "string" ||
    typeof value.favicon !== "string"
  ) {
    return undefined;
  }
  return {
    filePath: value.file_path,
    favicon: value.favicon,
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(typeof value.label === "string" ? { label: value.label } : {}),
    ...(typeof value.url === "string" ? { url: value.url } : {}),
    ...(typeof value.force === "boolean" ? { force: value.force } : {}),
  };
}

/** Preserve the native publication response while lifting its known fields. */
export function claudeArtifactOutput(value: unknown): ClaudeArtifactOutput {
  const decoded = decodePossibleJsonRecord(value);
  if (!decoded) return { raw: value };
  return {
    ...(typeof decoded.url === "string" ? { url: decoded.url } : {}),
    ...(typeof decoded.path === "string" ? { path: decoded.path } : {}),
    ...(typeof decoded.title === "string" ? { title: decoded.title } : {}),
    ...(typeof decoded.version === "string" ? { version: decoded.version } : {}),
    ...(decoded.capabilities !== undefined ? { capabilities: decoded.capabilities } : {}),
    ...(decoded.stored !== undefined ? { stored: decoded.stored } : {}),
    ...(Array.isArray(decoded.warnings)
      ? {
          warnings: decoded.warnings.filter(
            (warning): warning is string => typeof warning === "string",
          ),
        }
      : {}),
    ...(typeof decoded.contract === "string" ? { contract: decoded.contract } : {}),
    raw: value,
  };
}

/**
 * Upgrade the exact Claude Artifact tool lifecycle retained by the older hook
 * mapper into its dedicated RuntimeEvent variant. This is also used for
 * restart backfill, so artifacts published before the mapper fix appear
 * without replaying a synthetic requested/completed revision history.
 */
export function claudeArtifactFromToolCall(event: RuntimeEvent): RuntimeEvent | undefined {
  if (
    event.type !== "tool_call" ||
    event.providerKind !== "claude-code" ||
    event.name !== ARTIFACT_TOOL_NAME
  ) {
    return undefined;
  }
  const input = claudeArtifactInput(event.input);
  if (!input) return undefined;
  const phase =
    event.status === "completed" ? "completed" : event.status === "failed" ? "failed" : "requested";
  const {
    toolCallId,
    status: _status,
    name: _name,
    input: _input,
    output,
    type: _type,
    ...base
  } = event;
  return {
    ...base,
    type: "claude_artifact",
    toolUseId: toolCallId,
    phase,
    input,
    ...(output !== undefined ? { output: claudeArtifactOutput(output) } : {}),
  };
}

function decodePossibleJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
