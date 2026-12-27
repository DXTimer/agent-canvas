import { createHash } from "node:crypto";
import type { ClaudeUsageWindow } from "../../../shared/src/claude-subscriptions";
import { parseOAuth, type ClaudeAccountSecret, type ClaudeOAuth } from "./native-store";

export class ClaudeAccountError extends Error {
  constructor(
    public readonly kind: "login_required" | "unavailable",
    message: string,
    public readonly retryAt?: number,
  ) {
    super(message);
  }
}

export interface ClaudeSubscriptionProvider {
  identify(oauth: ClaudeOAuth): Promise<{
    id: string;
    email: string;
    organizationId: string;
    identity: ClaudeAccountSecret["identity"];
  }>;
  usage(oauth: ClaudeOAuth): Promise<ClaudeUsageWindow[]>;
  refresh(oauth: ClaudeOAuth): Promise<ClaudeOAuth>;
}

export function normalizeUsage(value: unknown): ClaudeUsageWindow[] {
  if (!value || typeof value !== "object")
    throw new ClaudeAccountError("unavailable", "Claude returned unreadable usage data.");
  const windows = new Map<string, ClaudeUsageWindow>();
  const add = (id: string, label: string, utilization: unknown, resetsAt: unknown) => {
    if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0)
      throw new ClaudeAccountError("unavailable", "Claude returned unreadable usage data.");
    windows.set(id, {
      id,
      label,
      usedPercent: utilization,
      resetsAt:
        typeof resetsAt === "string" && Number.isFinite(Date.parse(resetsAt))
          ? new Date(resetsAt).toISOString()
          : null,
    });
  };
  for (const [id, data] of Object.entries(value)) {
    if (id !== "five_hour" && !id.startsWith("seven_day")) continue;
    // This reports how weekly usage is distributed across products, not capacity.
    if (id === "seven_day_breakdown" || data === null) continue;
    const window = data as { utilization?: unknown; resets_at?: unknown; display_name?: string };
    add(
      id,
      id === "five_hour"
        ? "Five hours"
        : id === "seven_day"
          ? "Weekly"
          : `Weekly · ${window.display_name ?? id.slice(10).replaceAll("_", " ")}`,
      window?.utilization,
      window?.resets_at,
    );
  }
  // Current responses place some model/surface limits only in this array.
  // Observe every subscription constraint, even when its legacy field is null.
  const limits = (value as { limits?: unknown }).limits;
  if (Array.isArray(limits))
    for (const entry of limits) {
      if (!entry || typeof entry !== "object")
        throw new ClaudeAccountError("unavailable", "Claude returned unreadable usage data.");
      const { kind, group, percent, resets_at, scope } = entry;
      if (kind === "session") add("five_hour", "Five hours", percent, resets_at);
      else if (kind === "weekly_all") add("seven_day", "Weekly", percent, resets_at);
      else if (group === "weekly") {
        const name =
          [
            scope?.model?.display_name ?? scope?.model?.id,
            scope?.surface?.display_name ?? scope?.surface?.id,
          ]
            .filter((v): v is string => typeof v === "string" && !!v)
            .join(" · ") || String(kind);
        add(`seven_day_scoped_${name}`, `Weekly · ${name}`, percent, resets_at);
      }
    }
  const result = [...windows.values()];
  // Missing data never means unused quota.
  if (!["five_hour", "seven_day"].every((id) => result.some((w) => w.id === id)))
    throw new ClaudeAccountError(
      "unavailable",
      "Claude did not return both subscription usage windows.",
    );
  return result;
}

export function createClaudeSubscriptionProvider(
  fetcher: typeof fetch = fetch,
): ClaudeSubscriptionProvider {
  async function request(path: "profile" | "usage", oauth: ClaudeOAuth) {
    let response: Response;
    try {
      response = await fetcher(`https://api.anthropic.com/api/oauth/${path}`, {
        headers: {
          Authorization: `Bearer ${oauth.accessToken}`,
          "anthropic-beta": "oauth-2025-04-20",
          "user-agent": "agent-canvas/1.0",
        },
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      throw new ClaudeAccountError(
        "unavailable",
        "Claude account service is unreachable. Keeping the current login.",
      );
    }
    if (response.status === 401 || response.status === 403)
      throw new ClaudeAccountError(
        "login_required",
        "Claude could not authenticate this saved login. Sign in again to refresh it.",
      );
    if (!response.ok) {
      const retry = response.headers.get("retry-after");
      const seconds = retry ? Number(retry) : NaN;
      const retryAt = Number.isFinite(seconds)
        ? Date.now() + Math.max(60, seconds) * 1000
        : retry
          ? Date.parse(retry)
          : NaN;
      throw new ClaudeAccountError(
        "unavailable",
        `Claude usage is temporarily unavailable (HTTP ${response.status}).`,
        Number.isFinite(retryAt) ? retryAt : Date.now() + 120_000,
      );
    }
    try {
      return (await response.json()) as Record<string, unknown>;
    } catch {
      throw new ClaudeAccountError("unavailable", "Claude returned unreadable account data.");
    }
  }
  return {
    async identify(oauth) {
      const data = await request("profile", oauth);
      const account = data.account as
        | { uuid?: string; email?: string; display_name?: string }
        | undefined;
      const organization = data.organization as { uuid?: string; name?: string } | undefined;
      if (!account?.uuid || !account.email || !organization?.uuid)
        throw new ClaudeAccountError(
          "unavailable",
          "Claude did not return a verifiable account identity.",
        );
      return {
        id: createHash("sha256")
          .update(`${account.uuid}:${organization.uuid}`)
          .digest("hex")
          .slice(0, 32),
        email: account.email,
        organizationId: organization.uuid,
        identity: {
          accountUuid: account.uuid,
          emailAddress: account.email,
          organizationUuid: organization.uuid,
          displayName: account.display_name,
          organizationName: organization.name,
          billingType: "stripe_subscription",
        },
      };
    },
    async usage(oauth) {
      return normalizeUsage(await request("usage", oauth));
    },
    async refresh(oauth) {
      let response: Response;
      try {
        response = await fetcher("https://platform.claude.com/v1/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "agent-canvas/1.0" },
          body: JSON.stringify({
            grant_type: "refresh_token",
            refresh_token: oauth.refreshToken,
            client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
          }),
          redirect: "error",
          signal: AbortSignal.timeout(8_000),
        });
      } catch {
        throw new ClaudeAccountError(
          "unavailable",
          "Claude login refresh is temporarily unavailable.",
        );
      }
      let data: Record<string, unknown>;
      try {
        data = (await response.json()) as Record<string, unknown>;
      } catch {
        throw new ClaudeAccountError(
          "unavailable",
          "Claude returned unreadable login refresh data.",
        );
      }
      if (!response.ok) {
        if ([400, 401, 403].includes(response.status) && data.error === "invalid_grant")
          throw new ClaudeAccountError(
            "login_required",
            "This saved Claude login has expired. Sign in again and save the account.",
          );
        throw new ClaudeAccountError(
          "unavailable",
          "Claude login refresh is temporarily unavailable.",
        );
      }
      if (
        typeof data.access_token !== "string" ||
        typeof data.expires_in !== "number" ||
        data.expires_in <= 0
      )
        throw new ClaudeAccountError(
          "unavailable",
          "Claude returned incomplete login refresh data.",
        );
      return parseOAuth({
        ...oauth,
        accessToken: data.access_token,
        refreshToken:
          typeof data.refresh_token === "string" ? data.refresh_token : oauth.refreshToken,
        expiresAt: Date.now() + data.expires_in * 1000,
        scopes: typeof data.scope === "string" ? data.scope.split(" ") : oauth.scopes,
      });
    },
  };
}
