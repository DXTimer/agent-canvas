import {
  query as sdkQuery,
  type Query,
  type Options,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeProfileFailure } from "@agent-canvas/shared";
import type {
  ClaudeProfileProbeInput,
  ClaudeProfileProbeResult,
} from "./claude-profile-status-ports";
import {
  ClaudeProfileStatusError,
  profileFailure,
  normalizeClaudeAccount,
  normalizeClaudeQuota,
} from "./claude-profile-status-policy";

export type ClaudeProbeQuery = (input: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => Pick<
  Query,
  "initializationResult" | "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET" | "close"
>;

async function bounded<T>(work: Promise<T>, signal: AbortSignal, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let aborted: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        aborted = () =>
          reject(
            new ClaudeProfileStatusError(
              profileFailure("cancelled", "Claude account check was cancelled."),
            ),
          );
        if (signal.aborted) return aborted();
        signal.addEventListener("abort", aborted, { once: true });
        timer = setTimeout(
          () =>
            reject(
              new ClaudeProfileStatusError(
                profileFailure("provider_unavailable", "Claude account check timed out."),
              ),
            ),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (aborted) signal.removeEventListener("abort", aborted);
  }
}
function safeFailure(error: unknown, fallback: string): ClaudeProfileFailure {
  return error instanceof ClaudeProfileStatusError
    ? error.failure
    : profileFailure("provider_unavailable", fallback);
}
/** Initialization IPC only: no user prompt, inference turn, hooks, MCP discovery, or saved conversation. */
export function createClaudeProfileProbe(
  options: {
    runQuery?: ClaudeProbeQuery;
    now?: () => number;
    initializationTimeoutMs?: number;
    usageTimeoutMs?: number;
  } = {},
) {
  const now = options.now ?? Date.now;
  return async (input: ClaudeProfileProbeInput): Promise<ClaudeProfileProbeResult> => {
    const abort = new AbortController();
    const cancel = () => abort.abort();
    input.signal.addEventListener("abort", cancel, { once: true });
    if (input.signal.aborted) abort.abort();
    let q: ReturnType<ClaudeProbeQuery> | undefined;
    try {
      if (abort.signal.aborted)
        throw new ClaudeProfileStatusError(
          profileFailure("cancelled", "Claude account check was cancelled."),
        );
      q = (options.runQuery ?? sdkQuery)({
        // eslint-disable-next-line require-yield -- Initialization must never send a user prompt.
        prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
          if (!abort.signal.aborted)
            await new Promise<void>((resolve) =>
              abort.signal.addEventListener("abort", () => resolve(), { once: true }),
            );
        })(),
        options: {
          cwd: input.cwd,
          env: {
            ...input.runtime.environment,
            NO_FERMAT: "1",
            NO_FILETOFISH: "1",
            ENABLE_CLAUDEAI_MCP_SERVERS: "false",
            CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
            CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
            FORCE_CODE_TERMINAL: undefined,
          },
          ...(input.runtime.identity.executable
            ? { pathToClaudeCodeExecutable: input.runtime.identity.executable }
            : {}),
          abortController: abort,
          persistSession: false,
          settingSources: ["user", "project", "local"],
          settings: { ...input.settings, env: undefined, disableAllHooks: true },
          tools: [],
          mcpServers: {},
          strictMcpConfig: true,
          stderr: () => {},
        },
      });
      const init = await bounded(
        q.initializationResult(),
        abort.signal,
        options.initializationTimeoutMs ?? 10_000,
      );
      const account = normalizeClaudeAccount(init.account, input.login, input.runtime.environment);
      if (account.loginState === "unauthenticated") {
        const error = profileFailure(
          "login_required",
          "Sign in to Claude on this profile's owning host.",
        );
        return { account: { ok: false, error }, quota: { ok: false, error } };
      }
      const accountResult = { ok: true as const, value: account, checkedAt: now() };
      try {
        if (typeof q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== "function")
          throw new ClaudeProfileStatusError(
            profileFailure(
              "unsupported",
              "This Claude executable does not support subscription usage checks.",
            ),
          );
        const usage = await bounded(
          q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
          abort.signal,
          options.usageTimeoutMs ?? 5_000,
        );
        return {
          account: accountResult,
          quota: { ok: true, value: normalizeClaudeQuota(usage), checkedAt: now() },
        };
      } catch (error) {
        return {
          account: accountResult,
          quota: {
            ok: false,
            error: safeFailure(error, "Claude subscription usage could not be checked."),
          },
        };
      }
    } catch (error) {
      const failure = safeFailure(error, "Claude account information could not be checked.");
      return { account: { ok: false, error: failure }, quota: { ok: false, error: failure } };
    } finally {
      abort.abort();
      input.signal.removeEventListener("abort", cancel);
      try {
        q?.close();
      } catch {
        /* Cleanup errors cannot expose native output or erase an account observation. */
      }
    }
  };
}
