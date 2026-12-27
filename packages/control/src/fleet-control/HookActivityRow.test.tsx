import React from "react";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HookActivityRow } from "./HookActivityRow";
test("hook activity visibly distinguishes waiting from native completion", () => {
  const entry = {
    kind: "hook_activity" as const,
    hookId: "h",
    eventName: "Stop",
    status: "running" as const,
  };
  const running = renderToStaticMarkup(<HookActivityRow entry={entry} />);
  expect(running).toContain("Stop hook running");
  expect(running).toContain("Waiting for the provider hook to finish.");
  expect(running).not.toContain("completed");
  const failed = renderToStaticMarkup(
    <HookActivityRow entry={{ ...entry, status: "failed", exitCode: 1 }} />,
  );
  expect(failed).toContain("Stop hook failed");
  expect(failed).toContain("(exit 1)");
  expect(failed).not.toContain("Waiting for");
});
