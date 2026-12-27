import { CronExpressionParser } from "cron-parser";
import type { AutomationSchedule } from "./automations";

const formatters = new Map<string, Intl.DateTimeFormat>();
function localParts(at: number, timezone: string) {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timezone, formatter);
  }
  return Object.fromEntries(formatter.formatToParts(new Date(at)).map((p) => [p.type, p.value]));
}
function offset(at: number, timezone: string) {
  const p = localParts(at, timezone);
  return (
    Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!) -
    Math.floor(at / 60_000) * 60_000
  );
}
function localKey(at: number, timezone: string) {
  const p = localParts(at, timezone);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
function expression(schedule: Exclude<AutomationSchedule, { kind: "interval" | "once" }>) {
  if (schedule.kind === "cron") return schedule.expression;
  const [hour, minute] = schedule.time.split(":").map(Number);
  return `${minute} ${hour} * * ${schedule.kind === "weekdays" ? "1-5" : schedule.kind === "weekly" ? schedule.dayOfWeek : "*"}`;
}

export function validateAutomationSchedule(schedule: AutomationSchedule) {
  if (schedule.kind === "interval") {
    if (!Number.isSafeInteger(schedule.everyMs) || schedule.everyMs < 60_000)
      throw Error("Intervals must be at least one minute.");
    if (schedule.anchorAt && !Number.isFinite(Date.parse(schedule.anchorAt)))
      throw Error("Invalid interval anchor.");
  } else if (schedule.kind === "once") {
    if (!Number.isFinite(Date.parse(schedule.at))) throw Error("Invalid run time.");
  } else {
    try {
      localParts(Date.now(), schedule.timezone);
    } catch {
      throw Error("Choose a valid IANA timezone.");
    }
    if (schedule.kind !== "cron" && !/^([01]\d|2[0-3]):[0-5]\d$/u.test(schedule.time))
      throw Error("Time must use HH:mm.");
    if (
      schedule.kind === "weekly" &&
      (!Number.isInteger(schedule.dayOfWeek) || schedule.dayOfWeek < 0 || schedule.dayOfWeek > 6)
    )
      throw Error("Invalid weekday.");
    const cron = expression(schedule);
    if (cron.trim().split(/\s+/u).length !== 5) throw Error("Use a five-field cron expression.");
    try {
      CronExpressionParser.parse(cron, { tz: schedule.timezone });
    } catch {
      throw Error("Invalid cron expression.");
    }
  }
}

/** Strictly after the supplied instant. Calendar presets and cron share one clock. */
export function nextAutomationOccurrence(
  schedule: AutomationSchedule,
  after: number,
): string | undefined {
  if (schedule.kind === "once")
    return Date.parse(schedule.at) > after ? new Date(schedule.at).toISOString() : undefined;
  if (schedule.kind === "interval") {
    const anchor = Date.parse(schedule.anchorAt!);
    const step = Math.max(1, Math.floor((after - anchor) / schedule.everyMs) + 1);
    return new Date(anchor + step * schedule.everyMs).toISOString();
  }
  const cron = CronExpressionParser.parse(expression(schedule), {
    currentDate: new Date(after),
    tz: schedule.timezone,
  });
  for (let attempts = 0; attempts < 1000; attempts++) {
    const candidate = cron.next().getTime();
    const parts = localParts(candidate, schedule.timezone);
    // cron-parser can move a nonexistent spring-forward hour to the next hour.
    // Require the returned local fields to actually match the requested slot.
    if (
      !cron.fields.hour.values.includes(+parts.hour! as never) ||
      !cron.fields.minute.values.includes(+parts.minute! as never)
    )
      continue;
    const priorOffset = offset(candidate - 36 * 60 * 60_000, schedule.timezone);
    const candidateOffset = offset(candidate, schedule.timezone);
    const earlier = candidate - (priorOffset - candidateOffset);
    if (
      priorOffset > candidateOffset &&
      localKey(earlier, schedule.timezone) === localKey(candidate, schedule.timezone)
    )
      continue;
    return new Date(candidate).toISOString();
  }
  throw Error("No supported cron occurrence could be resolved.");
}

export function latestAutomationOccurrence(
  schedule: AutomationSchedule,
  at: number,
  firstDue: string,
): string {
  if (schedule.kind === "once") return firstDue;
  if (schedule.kind === "interval") {
    const anchor = Date.parse(schedule.anchorAt!);
    return new Date(
      anchor + Math.floor((at - anchor) / schedule.everyMs) * schedule.everyMs,
    ).toISOString();
  }
  const previous = CronExpressionParser.parse(expression(schedule), {
    currentDate: new Date(at + 1),
    tz: schedule.timezone,
  })
    .prev()
    .getTime();
  // Resolve through the same forward helper to apply gap/repeated-hour policy.
  let resolved = nextAutomationOccurrence(schedule, previous - 3 * 60 * 60_000 - 1);
  let latest = firstDue;
  while (resolved && Date.parse(resolved) <= at) {
    if (Date.parse(resolved) >= Date.parse(firstDue)) latest = resolved;
    resolved = nextAutomationOccurrence(schedule, Date.parse(resolved));
  }
  return latest;
}
