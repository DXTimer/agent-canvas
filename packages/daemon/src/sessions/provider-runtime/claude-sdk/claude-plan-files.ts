import { homedir } from "node:os";
import { extname, isAbsolute, relative, resolve } from "node:path";
import type { RuntimeEvent, RuntimeEventBase } from "@agent-canvas/shared";
import { resolveClaudeDirectory } from "../claude/claude-profile-config";

export type ClaudePlanFileWrite = {
  planPath: string;
  plan: string;
};

/**
 * Claude Code's native plan-mode directory. `CLAUDE_CONFIG_DIR` is part of the
 * harness contract; the default is the same `~/.claude` root used by the CLI.
 */
export function claudePlanDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const configDirectory = resolveClaudeDirectory(undefined, {
    homeDirectory: homedir(),
    configurationBaseDirectory: process.cwd(),
    cwd: process.cwd(),
    environment: env,
  });
  return resolve(configDirectory, "plans");
}

/**
 * Recognize only Claude Code's explicit plan-file Write contract:
 * a non-empty Markdown file inside the configured native plans directory.
 */
export function claudePlanFileWrite(
  input: unknown,
  planDirectory: string,
): ClaudePlanFileWrite | undefined {
  if (!isRecord(input)) return undefined;
  const rawPath = typeof input.file_path === "string" ? input.file_path.trim() : "";
  const content = typeof input.content === "string" ? input.content.trim() : "";
  if (!rawPath || !content) return undefined;

  const planPath = resolve(rawPath);
  const relativePath = relative(resolve(planDirectory), planPath);
  if (
    !relativePath ||
    relativePath === ".." ||
    relativePath.startsWith(`..${pathSeparator(relativePath)}`) ||
    isAbsolute(relativePath) ||
    extname(planPath).toLowerCase() !== ".md"
  ) {
    return undefined;
  }
  return { planPath, plan: content };
}

export function claudePlanDocumentFromWriteToolCall(
  event: RuntimeEvent,
  planDirectory: string,
): RuntimeEvent | undefined {
  if (
    event.type !== "tool_call" ||
    event.name !== "Write" ||
    event.providerKind !== "claude-code"
  ) {
    return undefined;
  }
  const planWrite = claudePlanFileWrite(event.input, planDirectory);
  if (!planWrite) return undefined;
  return claudePlanDocumentEvent(event, event.toolCallId, planWrite);
}

export function claudePlanDocumentEvent(
  base: RuntimeEventBase,
  toolUseId: string,
  write: ClaudePlanFileWrite,
): RuntimeEvent {
  return {
    ...base,
    type: "claude_plan_document",
    toolUseId,
    planPath: write.planPath,
    plan: write.plan,
  };
}

function pathSeparator(relativePath: string): string {
  return relativePath.includes("\\") ? "\\" : "/";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
