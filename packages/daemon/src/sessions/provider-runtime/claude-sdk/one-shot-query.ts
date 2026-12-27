/**
 * One bounded, non-interactive Agent SDK turn — the thing session naming has
 * been doing since it was written, extracted so a second caller can have it.
 *
 * Everything here was already in `synthesizeSessionIdentity`: the sanitized
 * project environment, the compiled-binary override, the abort that covers both
 * the caller's signal and a timeout, and the single-message prompt generator.
 * What is new is that a caller may ask for TOOLS and MORE THAN ONE TURN, which
 * naming never needed and the spoken rewriter does — it has to be able to open
 * a file to find out what a path in a reply actually refers to.
 *
 * That widening is exactly why the defaults here are the restrictive ones. A
 * caller gets no tools, one turn, and `permissionMode: "plan"` unless it says
 * otherwise; "plan" is not advisory, it is what makes the tool list read-only
 * in fact rather than by convention.
 */
import {
  query as sdkQuery,
  type Options as SdkOptions,
  type Query,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { statSync } from "node:fs";
import { programmaticClaudeEnvironment } from "../../agent-runtime-environment";
import type { ProviderInstanceRecord } from "@agent-canvas/shared";
import { prepareClaudeRuntime } from "../claude/claude-runtime-context";

export const COMPILED_CLAUDE_EXECUTABLE_ENV = "AGENT_CANVAS_CLAUDE_SDK_EXECUTABLE";

/** The SDK reports a missing cwd as a native-binary launch failure. */
export function claudeSdkLaunchErrorMessage(error: unknown, cwd: string): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes("Claude Code native binary") || !message.includes("failed to launch"))
    return message;
  try {
    if (!statSync(cwd).isDirectory())
      return `Cannot start Claude Code: context path ${cwd} is not a directory. Choose an existing context and retry.`;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR")
      return `Cannot start Claude Code: context path ${cwd} does not exist. Choose an existing context and retry.`;
    if (code === "EACCES")
      return `Cannot start Claude Code: context path ${cwd} is not accessible. Choose an accessible context and retry.`;
  }
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  const executable =
    /^Claude Code native binary at (.*) exists but failed to launch\./s.exec(message)?.[1] ??
    "the SDK-selected path";
  return `Cannot start Claude Code native executable at ${executable}${code ? ` (spawn error: ${code})` : ""}. Verify that it runs on this host or set ${COMPILED_CLAUDE_EXECUTABLE_ENV} to a working native executable. Context path: ${cwd}.`;
}

/** Injected so tests drive a fake generator without spawning the real CLI. */
export type SdkQueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options?: SdkOptions;
}) => Query;

/** One tool the model invoked, kept so a bad answer can be inspected afterwards. */
export type OneShotToolUse = { tool: string; input: unknown };

export type OneShotSdkResult = {
  /** Parsed structured output when a schema was supplied, else the raw result. */
  output: unknown;
  toolUses: OneShotToolUse[];
};

export type OneShotSdkQueryInput = {
  providerInstance?: ProviderInstanceRecord;
  localHostId?: string;
  prompt: string;
  /** The turn's working directory. Also the root a read-only tool may see. */
  cwd: string;
  /** Empty (the default) means no tools at all. */
  tools?: readonly string[];
  /** Defaults to "plan", which cannot write. */
  permissionMode?: NonNullable<SdkOptions["permissionMode"]>;
  maxTurns?: number;
  /** JSON Schema for structured output; omitted means free text. */
  schema?: Record<string, unknown>;
  timeoutMs?: number;
  /** Absent means the SDK's own default — this repo hardcodes no model id. */
  model?: string;
  signal?: AbortSignal;
  runQuery?: SdkQueryFn;
};

export async function* singletonSdkPrompt(text: string): AsyncIterable<SDKUserMessage> {
  yield {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
  } as SDKUserMessage;
}

function toolUsesIn(message: unknown): OneShotToolUse[] {
  const content = (message as { message?: { content?: unknown } } | undefined)?.message?.content;
  if (!Array.isArray(content)) return [];
  return content
    .filter(
      (block): block is { type: string; name?: unknown; input?: unknown } =>
        Boolean(block) &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "tool_use",
    )
    .map((block) => ({ tool: String(block.name ?? "unknown"), input: block.input }));
}

/**
 * Run the turn to completion and return its final output.
 *
 * Throws on an unsuccessful result — a refusal, a hit turn limit, an aborted
 * run — rather than returning a partial answer. Every caller of this has a
 * deterministic fallback, and a half-produced answer is worse than falling back
 * to it.
 */
export async function runOneShotSdkQuery(input: OneShotSdkQueryInput): Promise<OneShotSdkResult> {
  input.signal?.throwIfAborted();
  const abort = new AbortController();
  const abortFromCaller = () => abort.abort();
  input.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timeout = setTimeout(() => abort.abort(), input.timeoutMs ?? 45_000);
  const runQuery = input.runQuery ?? (sdkQuery as SdkQueryFn);
  const toolUses: OneShotToolUse[] = [];
  try {
    const runtime = input.providerInstance
      ? prepareClaudeRuntime({
          instance: input.providerInstance,
          localHostId: input.localHostId,
          transport: "claude-sdk",
          cwd: input.cwd,
          overlay: { NO_FERMAT: "1", NO_FILETOFISH: "1" },
        })
      : undefined;
    const env = runtime
      ? { ...runtime.environment }
      : programmaticClaudeEnvironment({
          cwd: input.cwd,
        });
    const compiledClaudeExecutable =
      runtime?.identity.executable ?? process.env[COMPILED_CLAUDE_EXECUTABLE_ENV]?.trim();
    const query = runQuery({
      prompt: singletonSdkPrompt(input.prompt),
      options: {
        cwd: input.cwd,
        env,
        abortController: abort,
        maxTurns: input.maxTurns ?? 1,
        persistSession: false,
        permissionMode: input.permissionMode ?? "plan",
        tools: [...(input.tools ?? [])],
        ...(input.schema
          ? { outputFormat: { type: "json_schema" as const, schema: input.schema } }
          : {}),
        ...(compiledClaudeExecutable
          ? { pathToClaudeCodeExecutable: compiledClaudeExecutable }
          : {}),
        ...(input.model ? { model: input.model } : {}),
      },
    });
    for await (const message of query) {
      if (message.type === "assistant") {
        toolUses.push(...toolUsesIn(message));
        continue;
      }
      if (message.type !== "result") continue;
      if (message.subtype !== "success") {
        throw new Error(
          message.errors.join("; ") || `Claude one-shot turn failed: ${message.subtype}`,
        );
      }
      return { output: message.structured_output ?? message.result, toolUses };
    }
    throw new Error("Claude one-shot turn ended without a result.");
  } catch (error) {
    const message = claudeSdkLaunchErrorMessage(error, input.cwd);
    if (error instanceof Error && message === error.message) throw error;
    throw new Error(message, { cause: error });
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", abortFromCaller);
    abort.abort();
  }
}
