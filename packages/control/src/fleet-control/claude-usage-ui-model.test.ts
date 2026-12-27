import { expect, test } from "bun:test";
import type {
  ClaudeObservation,
  ClaudeProfileQuota,
  ClaudeSubscriptionAccount,
} from "@agent-canvas/shared";
import {
  checkedAgo,
  claudeUsagePresentation,
  resetCountdown,
  subscriptionAccountQuota,
  usagePercent,
} from "./claude-usage-ui-model";

const now = Date.parse("2026-10-14T12:00:00Z");
const iso = (offset: number) => new Date(now + offset).toISOString();
const hour = 3_600_000;
const current = (
  windows: ClaudeProfileQuota["windows"],
): ClaudeObservation<ClaudeProfileQuota> => ({
  state: "current",
  checkedAt: iso(0),
  validUntil: iso(60_000),
  value: { windows },
});
const fiveHour = { id: "five_hour", label: "Five hour", usedPercent: 25, resetsAt: iso(2 * hour) };

test("usage shows provider percentages and the most-used reported window without summing windows", () => {
  const usage = claudeUsagePresentation(
    current([
      { id: "model_scoped:Fable", label: "Fable", usedPercent: 16, resetsAt: iso(hour) },
      { id: "seven_day", label: "Seven day", usedPercent: 96.5, resetsAt: iso(24 * hour) },
      fiveHour,
    ]),
    now,
  );
  expect(usage.windows.map((w) => w.id)).toEqual(["five_hour", "seven_day", "model_scoped:Fable"]);
  expect(usage.windows[0]?.remaining).toBe(75);
  expect(usage.windows[1]?.amount).toBe("3.5% left");
  expect(usage.limiting?.id).toBe("seven_day");
  expect(usage.limiting?.severity).toBe("near_limit");
  expect(usage.summary).toBe("Weekly · all models · 3.5% left");
  expect(usage.windows[2]?.guide).toBeUndefined();
});

test("the even-usage guide compares time with usage only for known unexpired fixed windows", () => {
  const usage = claudeUsagePresentation(
    current([
      { ...fiveHour, usedPercent: 80 },
      { ...fiveHour, id: "seven_day_sonnet", resetsAt: iso(7 * 24 * hour), usedPercent: 0 },
      { ...fiveHour, id: "custom", resetsAt: iso(hour) },
      { ...fiveHour, id: "seven_day", resetsAt: iso(8 * 24 * hour) },
    ]),
    now,
  );
  expect(usage.windows[0]?.guide?.timeLeftPercent).toBe(40);
  expect(usage.windows[0]?.guide?.label).toBe("Faster than even pace");
  expect(usage.windows.find((w) => w.id === "seven_day_sonnet")?.guide?.label).toBe(
    "Near even pace",
  );
  expect(usage.windows.find((w) => w.id === "custom")?.guide).toBeUndefined();
  expect(usage.windows.find((w) => w.id === "seven_day")?.guide).toBeUndefined();
  expect(claudeUsagePresentation(current([fiveHour]), now).windows[0]?.guide?.label).toBe(
    "Below even pace",
  );
});

test("freshness expiry and a passed reset retain history without inferred free quota or pace", () => {
  for (const time of [now + 60_000, now + 2 * hour]) {
    const usage = claudeUsagePresentation(current([fiveHour]), time);
    expect(usage.fresh).toBe(false);
    expect(usage.limiting).toBeUndefined();
    expect(usage.windows[0]?.amount).toBe("75% left at last check");
    expect(usage.windows[0]?.guide).toBeUndefined();
    expect(usage.windows[0]?.severity).toBe("historical");
  }
  const reset = current([{ ...fiveHour, resetsAt: iso(0) }]);
  expect(claudeUsagePresentation(reset, now).observation.state).toBe("stale");
  expect(claudeUsagePresentation(reset, now).windows[0]?.reset).toBe("Reset passed · check again");
});

test("null, absent and unavailable usage never become zero or available capacity", () => {
  const unknown = claudeUsagePresentation(current([{ ...fiveHour, usedPercent: null }]), now);
  expect(unknown.windows[0]?.remaining).toBeNull();
  expect(unknown.windows[0]?.amount).toBe("Usage unknown");
  expect(unknown.windows[0]?.guide).toBeUndefined();
  expect(unknown.limiting).toBeUndefined();
  expect(claudeUsagePresentation({ state: "unknown" }, now).windows).toEqual([]);
  expect(claudeUsagePresentation(current([]), now).summary).toBe("Usage unknown");
  expect(
    claudeUsagePresentation(
      {
        state: "unavailable",
        error: {
          code: "unsupported",
          operation: "check",
          message: "private output",
        },
      },
      now,
    ).summary,
  ).toBe("Usage unavailable");
});

test("reset countdowns handle exact boundaries and never claim that quota has cleared", () => {
  expect(resetCountdown(null, now)).toBe("Reset not reported");
  expect(resetCountdown("invalid", now)).toBe("Reset not reported");
  expect(resetCountdown(iso(1), now)).toBe("Resets in <1m");
  expect(resetCountdown(iso(60_000), now)).toBe("Resets in 1m");
  expect(resetCountdown(iso(61_000), now)).toBe("Resets in 2m");
  expect(resetCountdown(iso(2 * hour + 13 * 60_000), now)).toBe("Resets in 2h 13m");
  expect(resetCountdown(iso(3 * 24 * hour + 4 * hour), now)).toBe("Resets in 3d 4h");
  expect(resetCountdown(iso(-1), now)).toBe("Reset passed · check again");
  expect(checkedAgo(iso(0), now)).toBe("Checked just now");
  expect(checkedAgo(iso(-121_000), now)).toBe("Checked 2m ago");
});

test("display precision preserves zero, exhaustion, and tiny nonzero remaining amounts", () => {
  expect(usagePercent(0)).toBe("0");
  expect(usagePercent(100)).toBe("100");
  expect(usagePercent(0.001)).toBe("<0.1");
  expect(usagePercent(99.999)).toBe(">99.9");
  expect(usagePercent(14.25)).toBe("14.3");
  expect(usagePercent(100 - 99.9)).toBe("0.1");
  expect(usagePercent(100 - 0.1)).toBe("99.9");
  expect(
    claudeUsagePresentation(current([{ ...fiveHour, usedPercent: 100 }]), now).limiting?.severity,
  ).toBe("exhausted");
});

test("pool status uses its own two-minute contract and failed or missing checks remain historical", () => {
  const account = {
    status: "ready",
    checkedAt: iso(0),
    windows: [fiveHour],
  } as ClaudeSubscriptionAccount;
  expect(claudeUsagePresentation(subscriptionAccountQuota(account), now + 119_999).fresh).toBe(
    true,
  );
  expect(claudeUsagePresentation(subscriptionAccountQuota(account), now + 120_000).fresh).toBe(
    false,
  );
  expect(
    claudeUsagePresentation(subscriptionAccountQuota({ ...account, status: "login_required" }), now)
      .fresh,
  ).toBe(false);
  expect(subscriptionAccountQuota({ ...account, checkedAt: undefined }).state).toBe("unknown");
  expect(subscriptionAccountQuota({ ...account, checkedAt: "invalid" }).state).toBe("unknown");
});
