import {
  CLAUDE_SUBSCRIPTION_USAGE_TTL_MS,
  type ClaudeSubscriptionAccount,
} from "../../../shared/src/claude-subscriptions";

export function availableAccount(account: ClaudeSubscriptionAccount, now: number, threshold = 100) {
  return (
    account.enabled &&
    account.status === "ready" &&
    !!account.checkedAt &&
    now - Date.parse(account.checkedAt) < CLAUDE_SUBSCRIPTION_USAGE_TTL_MS &&
    account.windows.length >= 2 &&
    account.windows.every(
      (w) => w.usedPercent < threshold && (!w.resetsAt || Date.parse(w.resetsAt) > now),
    )
  );
}

export function chooseSubscription(
  accounts: ClaudeSubscriptionAccount[],
  now: number,
  threshold: number,
): string | undefined {
  const active = accounts.find((a) => a.active);
  // Failed/stale reads are not proof that the active account is exhausted.
  if (
    !active ||
    !active.checkedAt ||
    now - Date.parse(active.checkedAt) >= CLAUDE_SUBSCRIPTION_USAGE_TTL_MS ||
    !["ready", "limited"].includes(active.status) ||
    !active.windows.some((w) => w.usedPercent >= threshold)
  )
    return undefined;
  return accounts
    .filter((a) => !a.active && availableAccount(a, now, threshold))
    .sort(
      (a, b) =>
        Math.max(...a.windows.map((w) => w.usedPercent)) -
          Math.max(...b.windows.map((w) => w.usedPercent)) || a.id.localeCompare(b.id),
    )[0]?.id;
}

export function nextSubscriptionReset(accounts: ClaudeSubscriptionAccount[], now: number) {
  // An account with several exhausted windows only becomes usable after ALL
  // of those windows reset; choose the earliest such account across the pool.
  const resets = accounts
    .filter((a) => a.enabled && a.status === "limited")
    .flatMap((a) => {
      const blocked = a.windows.filter((w) => w.usedPercent >= 100);
      if (!blocked.length || blocked.some((w) => !w.resetsAt)) return [];
      const reset = Math.max(...blocked.map((w) => Date.parse(w.resetsAt!)));
      return reset > now ? [reset] : [];
    });
  return resets.length ? new Date(Math.min(...resets)).toISOString() : undefined;
}
