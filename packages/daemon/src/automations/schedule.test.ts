import { expect, test } from "bun:test";
import {
  latestAutomationOccurrence,
  nextAutomationOccurrence,
  validateAutomationSchedule,
} from "./schedule";

test("intervals keep their creation anchor and do not drift", () => {
  const schedule = {
    kind: "interval" as const,
    everyMs: 600_000,
    anchorAt: "2026-01-01T00:03:17.000Z",
  };
  expect(nextAutomationOccurrence(schedule, Date.parse("2026-01-01T00:16:00Z"))).toBe(
    "2026-01-01T00:23:17.000Z",
  );
  expect(
    latestAutomationOccurrence(
      schedule,
      Date.parse("2026-01-01T03:17:00Z"),
      "2026-01-01T00:13:17Z",
    ),
  ).toBe("2026-01-01T03:13:17.000Z");
});
test("wall-clock schedules skip DST gaps and repeat a local slot only once", () => {
  const gap = { kind: "daily" as const, time: "02:30", timezone: "America/New_York" };
  expect(nextAutomationOccurrence(gap, Date.parse("2026-03-07T07:30:00Z"))).toBe(
    "2026-03-09T06:30:00.000Z",
  );
  const repeated = { kind: "daily" as const, time: "01:30", timezone: "America/New_York" };
  expect(nextAutomationOccurrence(repeated, Date.parse("2026-11-01T04:00:00Z"))).toBe(
    "2026-11-01T05:30:00.000Z",
  );
  expect(nextAutomationOccurrence(repeated, Date.parse("2026-11-01T05:30:00Z"))).toBe(
    "2026-11-02T06:30:00.000Z",
  );
});
test("weekdays, weekly and cron preserve the selected timezone", () => {
  expect(
    nextAutomationOccurrence(
      { kind: "weekdays", time: "09:00", timezone: "Asia/Ho_Chi_Minh" },
      Date.parse("2026-10-02T02:00Z"),
    ),
  ).toBe("2026-10-05T02:00:00.000Z");
  expect(
    nextAutomationOccurrence(
      { kind: "weekly", time: "09:00", dayOfWeek: 0, timezone: "Asia/Ho_Chi_Minh" },
      Date.parse("2026-10-02T02:00Z"),
    ),
  ).toBe("2026-10-04T02:00:00.000Z");
  expect(() =>
    validateAutomationSchedule({ kind: "cron", expression: "* * * * * *", timezone: "UTC" }),
  ).toThrow();
  expect(() =>
    validateAutomationSchedule({ kind: "daily", time: "09:00", timezone: "Invalid/Zone" }),
  ).toThrow();
});
