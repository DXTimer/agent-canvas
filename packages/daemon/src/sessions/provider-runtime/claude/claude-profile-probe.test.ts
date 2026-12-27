import { expect, test } from "bun:test";
import type { SDKControlInitializeResponse } from "@anthropic-ai/claude-agent-sdk";
import { createClaudeProfileProbe } from "./claude-profile-probe";
import { normalizeClaudeAccount, normalizeClaudeQuota } from "./claude-profile-status-policy";
import {
  ACCOUNT,
  INIT,
  USAGE,
  profile,
  observationContext,
} from "./claude-profile-status.test-fixture";

test("initialization probe never sends a prompt or enables hooks/MCP and always closes its native query", async () => {
  let closed = 0;
  let promptResult: Promise<IteratorResult<unknown>> | undefined;
  const probe = createClaudeProfileProbe({
    now: () => 1000,
    runQuery: ({ prompt, options }) => {
      expect(options.env?.CLAUDE_CONFIG_DIR).toBe("/accounts/shared");
      expect(options.pathToClaudeCodeExecutable).toBe("/native/claude");
      expect(options.persistSession).toBe(false);
      expect(options.tools).toEqual([]);
      expect(options.settings).toMatchObject({ disableAllHooks: true });
      expect(options.strictMcpConfig).toBe(true);
      expect(options.mcpServers).toEqual({});
      expect(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
      promptResult = prompt[Symbol.asyncIterator]().next();
      return {
        initializationResult: async () => INIT,
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (options) => {
          expect(options).toEqual({ skipBehaviors: true });
          return USAGE;
        },
        close: () => {
          closed++;
        },
      };
    },
  });
  const result = await probe({
    ...observationContext(profile()),
    signal: new AbortController().signal,
  });
  expect(result.account).toMatchObject({
    ok: true,
    value: { authMode: "subscription", accountId: "account-a", organizationId: "org-a" },
  });
  expect(result.quota).toMatchObject({ ok: true, value: { windows: [{ usedPercent: 25 }] } });
  expect(await promptResult).toEqual({ done: true, value: undefined });
  expect(closed).toBe(1);
});

test.each(["rejection", "timeout", "unsupported"])(
  "optional usage %s preserves successful account initialization",
  async (failure) => {
    let closed = false;
    const probe = createClaudeProfileProbe({
      usageTimeoutMs: 5,
      runQuery: () => ({
        initializationResult: async () => INIT,
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
          if (failure === "timeout") return await new Promise(() => {});
          if (failure === "unsupported") return { ...USAGE, rate_limits_available: false };
          throw new Error("secret-native-command-output");
        },
        close: () => {
          closed = true;
        },
      }),
    });
    const result = await probe({
      ...observationContext(profile()),
      signal: new AbortController().signal,
    });
    expect(result.account.ok).toBe(true);
    expect(result.quota.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret-native-command-output");
    expect(closed).toBe(true);
  },
);

test("initialization deadline and caller cancellation close the native query without leaking errors", async () => {
  for (const cancel of [false, true]) {
    let closed = false;
    const abort = new AbortController();
    const probe = createClaudeProfileProbe({
      initializationTimeoutMs: 5,
      runQuery: () => ({
        initializationResult: () => {
          if (cancel) abort.abort();
          return new Promise(() => {});
        },
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => USAGE,
        close: () => {
          closed = true;
        },
      }),
    });
    const result = await probe({ ...observationContext(profile()), signal: abort.signal });
    expect(result.account).toMatchObject({
      ok: false,
      error: { code: cancel ? "cancelled" : "provider_unavailable" },
    });
    expect(closed).toBe(true);
  }
});

test("native subscription identity is not inferred from an API configuration or unmatched login metadata", () => {
  const metadata = observationContext(profile()).login;
  expect(
    normalizeClaudeAccount({ ...ACCOUNT, apiKeySource: "environment" }, metadata),
  ).toMatchObject({ authMode: "api", loginState: "unknown" });
  expect(normalizeClaudeAccount({ ...ACCOUNT, apiProvider: "bedrock" }, metadata).authMode).toBe(
    "cloud",
  );
  expect(
    normalizeClaudeAccount(ACCOUNT, { ...metadata, email: "other@example.test" }).accountId,
  ).toBeUndefined();
  expect(normalizeClaudeAccount({}, metadata)).toMatchObject({
    authMode: "unknown",
    loginState: "unknown",
  });
  expect(
    normalizeClaudeAccount(ACCOUNT, metadata, { CLAUDE_CODE_USE_POWERSHELL_TOOL: "1" }).authMode,
  ).toBe("subscription");
  expect(normalizeClaudeAccount(ACCOUNT, metadata, { CLAUDE_CODE_USE_BEDROCK: "1" }).authMode).toBe(
    "cloud",
  );
  expect(normalizeClaudeAccount({ ...ACCOUNT, tokenSource: undefined }, metadata).authMode).toBe(
    "subscription",
  );
  expect(
    normalizeClaudeAccount(
      { ...ACCOUNT, tokenSource: undefined, apiKeySource: undefined },
      metadata,
      { ANTHROPIC_API_KEY: "explicit" },
    ).authMode,
  ).toBe("api");
});

test("native missing login yields login_required without issuing a usage request", async () => {
  const probe = createClaudeProfileProbe({
    runQuery: () => ({
      initializationResult: async () =>
        ({
          ...INIT,
          account: { tokenSource: "none", apiKeySource: "none" },
        }) as SDKControlInitializeResponse,
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => {
        throw new Error("must not query usage");
      },
      close: () => {},
    }),
  });
  expect(
    (await probe({ ...observationContext(profile()), signal: new AbortController().signal }))
      .account,
  ).toMatchObject({ ok: false, error: { code: "login_required" } });
});

test("malformed and missing usage never become zero capacity estimates; provider model windows remain visible", () => {
  const quota = normalizeClaudeQuota({
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: NaN, resets_at: "bad" },
      seven_day: { utilization: 115, resets_at: null },
      model_scoped: [
        { display_name: "Provider Model", utilization: 13, resets_at: "2030-01-01T00:00:00+00:00" },
      ],
    },
  });
  expect(quota.windows.map((w) => w.usedPercent)).toEqual([null, null, 13]);
  expect(quota.windows[0]?.resetsAt).toBeNull();
  expect(quota.windows[2]?.label).toBe("Provider Model");
  expect(() => normalizeClaudeQuota({ rate_limits_available: true, rate_limits: {} })).toThrow(
    "did not report",
  );
  expect(() => normalizeClaudeQuota({ rate_limits_available: false, rate_limits: null })).toThrow(
    "unavailable",
  );
});
