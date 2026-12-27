import { z } from "zod";
import type {
  ClaudeAccountStatus,
  ClaudeObservation,
  ClaudeProfileFailure,
  ClaudeProfileQuota,
} from "@agent-canvas/shared";

export class ClaudeProfileStatusError extends Error {
  constructor(readonly failure: ClaudeProfileFailure) {
    super(failure.message);
    this.name = "ClaudeProfileStatusError";
  }
}
export function profileFailure(
  code: ClaudeProfileFailure["code"],
  message: string,
  operation: ClaudeProfileFailure["operation"] = "check",
): ClaudeProfileFailure {
  return { code, operation, message };
}
export type ClaudeLoginMetadata = {
  accountId?: string;
  email?: string;
  organizationId?: string;
  organizationName?: string;
};
const optionalText = z.string().min(1).max(1024).optional();
const accountSchema = z.object({
  email: optionalText,
  organization: optionalText,
  subscriptionType: optionalText,
  tokenSource: optionalText,
  apiKeySource: optionalText,
  apiProvider: optionalText,
});
export function normalizeClaudeAccount(
  raw: unknown,
  metadata: ClaudeLoginMetadata,
  environment: Readonly<Record<string, string>> = {},
): ClaudeAccountStatus {
  const parsed = accountSchema.safeParse(raw);
  if (!parsed.success)
    throw new ClaudeProfileStatusError(
      profileFailure("provider_unavailable", "Claude returned invalid account metadata."),
    );
  const a = parsed.data;
  const token = !!a.tokenSource && a.tokenSource !== "none";
  const api =
    (!!a.apiKeySource && a.apiKeySource !== "none") ||
    !!environment.ANTHROPIC_API_KEY ||
    !!environment.ANTHROPIC_AUTH_TOKEN;
  const cloud = [
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_MANTLE",
  ].some((key) => {
    const value = environment[key];
    return !!value && value !== "0" && value !== "false";
  });
  const mode =
    a.apiProvider === "gateway" || !!environment.ANTHROPIC_BASE_URL
      ? "gateway"
      : cloud || (a.apiProvider && a.apiProvider !== "firstParty")
        ? "cloud"
        : api
          ? "api"
          : a.tokenSource !== "none" &&
              a.email &&
              a.subscriptionType &&
              (token || a.apiProvider === "firstParty")
            ? "subscription"
            : "unknown";
  const matches =
    mode === "subscription" &&
    !!a.email &&
    a.email === metadata.email &&
    (!a.organization ||
      a.organization === metadata.organizationId ||
      a.organization === metadata.organizationName);
  return {
    source: "claude-sdk-initialization",
    loginState:
      mode === "subscription" && a.email
        ? "authenticated"
        : mode === "unknown" && a.tokenSource === "none"
          ? "unauthenticated"
          : "unknown",
    authMode: mode,
    ...(a.email ? { email: a.email } : {}),
    ...(a.subscriptionType ? { subscriptionType: a.subscriptionType } : {}),
    ...(a.apiProvider ? { apiProvider: a.apiProvider } : {}),
    ...(matches
      ? {
          accountId: metadata.accountId,
          organizationId: metadata.organizationId,
          organizationName: metadata.organizationName,
        }
      : {}),
  };
}

/** Experimental provider shape stays behind a structural decoder, never a capacity estimate. */
export function normalizeClaudeQuota(raw: unknown): ClaudeProfileQuota {
  const parsed = z
    .object({
      rate_limits_available: z.boolean(),
      rate_limits: z.record(z.string(), z.unknown()).nullable(),
    })
    .safeParse(raw);
  if (!parsed.success)
    throw new ClaudeProfileStatusError(
      profileFailure("provider_unavailable", "Claude returned invalid usage information."),
    );
  if (!parsed.data.rate_limits_available || !parsed.data.rate_limits)
    throw new ClaudeProfileStatusError(
      profileFailure(
        "unsupported",
        "Subscription usage is unavailable for this authentication mode.",
      ),
    );
  const windows: ClaudeProfileQuota["windows"] = [];
  const add = (id: string, label: string, rawWindow: unknown) => {
    if (!rawWindow || typeof rawWindow !== "object") return;
    const w = rawWindow as Record<string, unknown>;
    if (!("utilization" in w) && !("resets_at" in w)) return;
    const usedPercent =
      typeof w.utilization === "number" &&
      Number.isFinite(w.utilization) &&
      w.utilization >= 0 &&
      w.utilization <= 100
        ? w.utilization
        : null;
    const reset = z.iso.datetime({ offset: true }).safeParse(w.resets_at);
    windows.push({
      id,
      label,
      usedPercent,
      resetsAt: reset.success ? new Date(reset.data).toISOString() : null,
    });
  };
  for (const [id, window] of Object.entries(parsed.data.rate_limits)) {
    if (id === "five_hour" || id === "seven_day" || /^seven_day_[a-z0-9_]+$/.test(id))
      add(
        id,
        id === "five_hour"
          ? "Five hour"
          : id === "seven_day"
            ? "Seven day"
            : id.replaceAll("_", " "),
        window,
      );
  }
  const scoped = parsed.data.rate_limits.model_scoped;
  if (Array.isArray(scoped))
    for (const w of scoped)
      if (w && typeof w.display_name === "string" && w.display_name.length <= 128)
        add(`model_scoped:${w.display_name}`, w.display_name, w);
  if (!windows.length)
    throw new ClaudeProfileStatusError(
      profileFailure(
        "provider_unavailable",
        "Claude did not report any subscription usage windows.",
      ),
    );
  return { windows };
}
export function ageClaudeObservation<T>(
  observation: ClaudeObservation<T>,
  now: number,
): ClaudeObservation<T> {
  return observation.state === "current" && Date.parse(observation.validUntil) <= now
    ? { ...observation, state: "stale" }
    : observation;
}
