import { expect, test } from "bun:test";
import type { AutomationDefinition, AutomationRun } from "@agent-canvas/shared";
import {
  automationRunDescription,
  automationRunPresentation,
  automationSchedulePreview,
} from "./automation-presentation";

test("editor previews keep interval anchors and apply scheduler DST policy", () => {
  expect(
    automationSchedulePreview(
      { kind: "interval", everyMs: 600_000, anchorAt: "2026-01-01T00:03:17Z" },
      Date.parse("2026-01-01T00:16:00Z"),
    ).at,
  ).toBe("2026-01-01T00:23:17.000Z");
  expect(
    automationSchedulePreview(
      { kind: "daily", time: "02:30", timezone: "America/New_York" },
      Date.parse("2026-03-07T07:30Z"),
    ).at,
  ).toBe("2026-03-09T06:30:00.000Z");
  expect(
    automationSchedulePreview(
      { kind: "daily", time: "01:30", timezone: "America/New_York" },
      Date.parse("2026-11-01T05:30Z"),
    ).at,
  ).toBe("2026-11-02T06:30:00.000Z");
});

test("invalid and past schedules return actionable preview errors", () => {
  const now = Date.parse("2026-10-04T00:00Z");
  expect(automationSchedulePreview({ kind: "interval", everyMs: 0 }, now).error).toBe(
    "Intervals must be at least one minute.",
  );
  expect(automationSchedulePreview({ kind: "once", at: "2026-10-03T00:00Z" }, now).error).toBe(
    "Choose a future date and time.",
  );
  expect(
    automationSchedulePreview({ kind: "cron", expression: "* * * * * *", timezone: "UTC" }, now)
      .error,
  ).toBe("Use a five-field cron expression.");
  expect(
    automationSchedulePreview({ kind: "daily", time: "09:00", timezone: "Invalid/Zone" }, now)
      .error,
  ).toBe("Choose a valid IANA timezone.");
});

const definition: AutomationDefinition = {
  id: "automation",
  hostId: "host",
  name: "Heartbeat",
  prompt: "Check for changes.",
  target: { kind: "heartbeat", sessionId: "conversation" },
  schedule: { kind: "interval", everyMs: 3_600_000, anchorAt: "2026-10-04T00:00Z" },
  status: "active",
  revision: 1,
  starts: 0,
  createdAt: "2026-10-04T00:00Z",
  updatedAt: "2026-10-04T00:00Z",
};
function run(state: AutomationRun["state"], extra: Partial<AutomationRun> = {}): AutomationRun {
  return {
    id: "run",
    automationId: definition.id,
    hostId: definition.hostId,
    revision: 1,
    definition,
    state,
    source: "manual",
    dueAt: definition.createdAt,
    createdAt: definition.createdAt,
    updatedAt: definition.createdAt,
    ...extra,
  };
}

test("failure and uncertain delivery cannot be hidden by a previously reported no-change result", () => {
  const result = { outcome: "no_change" as const };
  expect(automationRunPresentation(run("failed", { result })).label).toBe("Failed");
  expect(automationRunPresentation(run("needs_attention", { result })).label).toBe("Needs review");
  expect(automationRunPresentation(run("completed", { result })).label).toBe("No change");
  expect(automationRunPresentation(run("failed", { reason: "Precheck timed out." })).label).toBe(
    "Precheck failed",
  );
  expect(automationRunPresentation(run("queued")).label).toBe("Waiting for conversation");
});

test("interaction waits and precheck failures explain the action required", () => {
  expect(automationRunPresentation(run("running"), true)).toEqual({
    label: "Waiting for your response",
    variant: "warning",
  });
  expect(
    automationRunPresentation(run("completed", { result: { outcome: "no_change" } }), true).label,
  ).toBe("No change");
  expect(
    automationRunDescription(
      run("failed", {
        precheck: { exitCode: 7, stdout: "", stderr: "failure", timedOut: false },
      }),
    ),
  ).toContain("code 7");
  expect(
    automationRunDescription(
      run("failed", {
        definition: { ...definition, precheck: { command: "sleep 5", timeoutSeconds: 1 } },
        precheck: { exitCode: null, stdout: "", stderr: "", timedOut: true },
      }),
    ),
  ).toBe("Precheck exceeded its 1 second timeout.");
});
