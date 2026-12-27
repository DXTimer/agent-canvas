import type { AutomationDefinition, AutomationRun, AutomationSchedule } from "@agent-canvas/shared";
import {
  nextAutomationOccurrence,
  validateAutomationSchedule,
} from "@agent-canvas/shared/automation-schedule";

export function automationScheduleLabel(definition: Pick<AutomationDefinition, "schedule">) {
  const schedule = definition.schedule;
  if (schedule.kind === "interval") {
    const minutes = schedule.everyMs / 60_000;
    if (minutes === 60) return "Every hour";
    return minutes % 60 === 0
      ? `Every ${minutes / 60} ${minutes === 60 ? "hour" : "hours"}`
      : `Every ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  if (schedule.kind === "once") return `Once · ${automationDateLabel(schedule.at)}`;
  if (schedule.kind === "cron") return `${schedule.expression} · ${schedule.timezone}`;
  const day =
    schedule.kind === "weekly"
      ? ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][
          schedule.dayOfWeek
        ]
      : schedule.kind === "weekdays"
        ? "Weekdays"
        : "Daily";
  return `${day} at ${schedule.time} · ${schedule.timezone}`;
}

export function automationDateLabel(at: string, timezone?: string) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(timezone ? { timeZone: timezone, timeZoneName: "short" } : {}),
  }).format(new Date(at));
}

export function automationSchedulePreview(schedule: AutomationSchedule, now: number) {
  try {
    validateAutomationSchedule(schedule);
    const next = nextAutomationOccurrence(schedule, now);
    return next
      ? {
          at: next,
          label: automationDateLabel(next, "timezone" in schedule ? schedule.timezone : undefined),
        }
      : { error: "Choose a future date and time." };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function automationRunPresentation(
  run: AutomationRun,
  waitingForResponse = false,
): {
  label: string;
  variant: "success" | "warning" | "error" | "accent" | "neutral";
} {
  // A reported result cannot hide a later provider or delivery failure.
  if (run.state === "failed")
    return {
      label: run.reason?.startsWith("Precheck") ? "Precheck failed" : "Failed",
      variant: "error",
    };
  if (run.state === "needs_attention") return { label: "Needs review", variant: "warning" };
  if (run.state === "cancelled") return { label: "Cancelled", variant: "neutral" };
  if (run.state === "skipped")
    return {
      label: run.reason === "Precheck reported no work." ? "No work to run" : "Skipped",
      variant: "neutral",
    };
  if (run.state === "completed") {
    if (run.result?.outcome === "needs_attention")
      return { label: "Needs attention", variant: "warning" };
    return {
      label: run.result?.outcome === "no_change" ? "No change" : "Completed",
      variant: "success",
    };
  }
  if (run.state === "queued")
    return {
      label: run.definition.target.kind === "heartbeat" ? "Waiting for conversation" : "Queued",
      variant: "neutral",
    };
  if (run.state === "running" && waitingForResponse)
    return { label: "Waiting for your response", variant: "warning" };
  return {
    label: { prechecking: "Checking for work", dispatching: "Starting", running: "Running" }[
      run.state
    ],
    variant: "accent",
  };
}

export function automationRunDescription(run: AutomationRun) {
  if (run.state === "failed" && run.precheck) {
    if (run.precheck.timedOut)
      return `Precheck exceeded its ${run.definition.precheck?.timeoutSeconds ?? 30} second timeout.`;
    if (run.precheck.exitCode !== null)
      return `Precheck exited with code ${run.precheck.exitCode}. Open run details for output.`;
  }
  const description = run.reason ?? run.result?.summary;
  return description?.replace(/[.!]$/u, "") === automationRunPresentation(run).label
    ? undefined
    : description;
}
