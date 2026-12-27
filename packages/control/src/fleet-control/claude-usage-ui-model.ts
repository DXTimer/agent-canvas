import {
  CLAUDE_SUBSCRIPTION_USAGE_TTL_MS,
  type ClaudeObservation,
  type ClaudeProfileQuota,
  type ClaudeSubscriptionAccount,
} from "@agent-canvas/shared";
import { ageProfileObservation } from "./claude-profile-ui-model";

type UsageWindow = ClaudeProfileQuota["windows"][number];
const minute = 60_000;

/** Display precision must not turn almost exhausted into exhausted (or free). */
export function usagePercent(value: number) {
  const tolerance = Number.EPSILON * 100;
  if (value > 0 && value < 0.1 - tolerance) return "<0.1";
  if (value < 100 && value > 99.9 + tolerance) return ">99.9";
  return String(Number(value.toFixed(1)));
}

export function resetCountdown(resetsAt: string | null, now: number) {
  if (!resetsAt || !Number.isFinite(Date.parse(resetsAt))) return "Reset not reported";
  const remaining = Date.parse(resetsAt) - now;
  if (remaining <= 0) return "Reset passed · check again";
  if (remaining < minute) return "Resets in <1m";
  const minutes = Math.ceil(remaining / minute);
  if (minutes >= 24 * 60)
    return `Resets in ${Math.floor(minutes / (24 * 60))}d ${Math.floor((minutes % (24 * 60)) / 60)}h`;
  if (minutes >= 60) return `Resets in ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `Resets in ${minutes}m`;
}

export function checkedAgo(checkedAt: string, now: number) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(checkedAt)) / minute));
  if (minutes < 1) return "Checked just now";
  if (minutes < 60) return `Checked ${minutes}m ago`;
  if (minutes < 24 * 60) return `Checked ${Math.floor(minutes / 60)}h ago`;
  return `Checked ${Math.floor(minutes / (24 * 60))}d ago`;
}

function windowLabel(window: UsageWindow) {
  if (window.id === "five_hour") return "Five-hour limit";
  if (window.id === "seven_day") return "Weekly · all models";
  if (window.id.startsWith("seven_day_"))
    return `Weekly · ${window.id.slice("seven_day_".length).replaceAll("_", " ")}`;
  return window.label;
}

/** A fixed-window guide, not a provider prediction or an inference of token capacity. */
function evenUsageGuide(window: UsageWindow, now: number) {
  if (window.usedPercent === null || !window.resetsAt) return undefined;
  const duration =
    window.id === "five_hour"
      ? 5 * 60 * minute
      : window.id === "seven_day" || window.id.startsWith("seven_day_")
        ? 7 * 24 * 60 * minute
        : undefined;
  if (!duration) return undefined;
  const untilReset = Date.parse(window.resetsAt) - now;
  // Unknown/model-scoped windows and inconsistent reset times have no guide.
  if (untilReset <= 0 || untilReset > duration) return undefined;
  const timeLeftPercent = (untilReset / duration) * 100;
  const difference = window.usedPercent - (100 - timeLeftPercent);
  return {
    timeLeftPercent,
    label:
      difference > 5
        ? "Faster than even pace"
        : difference < -5
          ? "Below even pace"
          : "Near even pace",
    description: `${usagePercent(timeLeftPercent)}% of window time left. Compares usage with elapsed time; not a forecast.`,
  };
}

export function claudeUsagePresentation(input: ClaudeObservation<ClaudeProfileQuota>, now: number) {
  let observation = ageProfileObservation(input, now);
  if (
    observation.state === "current" &&
    observation.value.windows.some((w) => w.resetsAt && Date.parse(w.resetsAt) <= now)
  )
    observation = { ...observation, state: "stale" };
  const measured =
    observation.state === "current" || observation.state === "stale" ? observation : undefined;
  const fresh = observation.state === "current";
  const rank = (window: UsageWindow) =>
    window.id === "five_hour" ? 0 : window.id === "seven_day" ? 1 : 2;
  const windows = measured
    ? [...measured.value.windows]
        .sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label))
        .map((window) => {
          const known = window.usedPercent !== null;
          const remaining = known ? 100 - window.usedPercent! : null;
          return {
            ...window,
            label: windowLabel(window),
            remaining,
            amount: known
              ? `${usagePercent(remaining!)}% left${fresh ? "" : " at last check"}`
              : "Usage unknown",
            used: known ? `${usagePercent(window.usedPercent!)}% used` : "Not reported by Claude",
            reset: resetCountdown(window.resetsAt, now),
            guide: fresh ? evenUsageGuide(window, now) : undefined,
            severity: !fresh
              ? ("historical" as const)
              : !known
                ? ("unknown" as const)
                : window.usedPercent! >= 100
                  ? ("exhausted" as const)
                  : window.usedPercent! >= 90
                    ? ("near_limit" as const)
                    : ("normal" as const),
          };
        })
    : [];
  const limiting = fresh
    ? windows
        .filter((window) => window.usedPercent !== null)
        .sort((a, b) => b.usedPercent! - a.usedPercent!)[0]
    : undefined;
  const summary = !measured
    ? observation.state === "unavailable"
      ? "Usage unavailable"
      : "Usage not checked"
    : !fresh
      ? "Usage stale · check again"
      : limiting
        ? `${limiting.label} · ${limiting.amount}`
        : "Usage unknown";
  return { observation, windows, fresh, limiting, summary };
}

/** The pool and profile probe have different freshness contracts. */
export function subscriptionAccountQuota(
  account: ClaudeSubscriptionAccount,
): ClaudeObservation<ClaudeProfileQuota> {
  if (!account.checkedAt || !Number.isFinite(Date.parse(account.checkedAt)))
    return { state: "unknown" };
  return {
    state: account.status === "ready" || account.status === "limited" ? "current" : "stale",
    value: { windows: account.windows },
    checkedAt: account.checkedAt,
    validUntil: new Date(
      Date.parse(account.checkedAt) + CLAUDE_SUBSCRIPTION_USAGE_TTL_MS,
    ).toISOString(),
  };
}
