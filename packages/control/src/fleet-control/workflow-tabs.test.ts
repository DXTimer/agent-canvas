import { expect, test } from "bun:test";
import { lastRunLabel, workflowTabFromParam } from "./workflow-tabs";

test("a workflow row says how its last run went and when", () => {
  const now = Date.parse("2026-09-30T12:00:00.000Z");
  expect(lastRunLabel({ status: "succeeded", createdAt: "2026-09-30T10:00:00.000Z" }, now)).toBe(
    "Last run succeeded · 2h ago",
  );
  expect(
    lastRunLabel({ status: "waiting_human", createdAt: "2026-09-30T11:55:00.000Z" }, now),
  ).toBe("Last run waiting for you · 5m ago");
  expect(lastRunLabel(undefined, now)).toBe("");
});

test("unknown tab params fall back to no tab", () => {
  expect(workflowTabFromParam("runs")).toBe("runs");
  expect(workflowTabFromParam("editor")).toBeUndefined();
});
