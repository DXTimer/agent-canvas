/* eslint-disable @typescript-eslint/no-explicit-any */
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "bun:test";
import { SessionLaunchQueue } from "./ComposeView";
import type { SessionComposerLaunchRenderModel } from "./session-composer-model";

function launch(
  operationId: string,
  overrides: Partial<SessionComposerLaunchRenderModel>,
): SessionComposerLaunchRenderModel {
  return {
    operationId,
    idempotencyKey: `${operationId}-key`,
    hostId: "host-a",
    hostLabel: "Machine A",
    projectId: "alpha",
    projectLabel: "Alpha",
    prompt: "Prepare the first deployment",
    phase: "queued",
    message: "Waiting behind another launch.",
    queuePosition: 2,
    attempt: 1,
    cancelable: true,
    retryable: false,
    actionPending: false,
    actionError: "",
    error: "",
    cancel: () => undefined,
    retry: () => undefined,
    ...overrides,
  };
}

function rowButtons(row: ReactElement<any>) {
  const endContent = row.props.endContent as ReactNode;
  if (!isValidElement<{ children?: ReactNode }>(endContent)) return [];
  return Children.toArray(endContent.props.children).filter(isValidElement) as ReactElement<any>[];
}

test("renders multiple launches as distinct newest-first queue rows", () => {
  const newer = launch("launch-newer", {
    hostId: "host-b",
    hostLabel: "Machine B",
    projectId: "beta",
    projectLabel: "Beta",
    prompt: "Repair the release pipeline",
    phase: "failed",
    message: "Session launch failed.",
    queuePosition: undefined,
    attempt: 3,
    cancelable: false,
    retryable: true,
    actionError: "retry failed: host unavailable",
  });
  const older = launch("launch-older", {});

  const markup = renderToStaticMarkup(<SessionLaunchQueue operations={[newer, older]} />);

  expect(markup).toContain("Session launch queue");
  expect(markup).toContain("Machine B · Beta");
  expect(markup).toContain("Repair the release pipeline");
  expect(markup).toContain("Failed · Session launch failed. · Attempt 3");
  expect(markup).toContain("retry failed: host unavailable");
  expect(markup).toContain("Machine A · Alpha");
  expect(markup).toContain("Queued · Waiting behind another launch. · Queue position 2");
  expect(markup.indexOf("Machine B · Beta")).toBeLessThan(markup.indexOf("Machine A · Alpha"));
});

test("row actions retain their operation-specific handlers and pending state", () => {
  const actions: string[] = [];
  const retrying = launch("launch-retry", {
    phase: "failed",
    cancelable: false,
    retryable: true,
    actionPending: true,
    retry: () => actions.push("retry:launch-retry"),
  });
  const canceling = launch("launch-cancel", {
    cancel: () => actions.push("cancel:launch-cancel"),
  });
  const ready = launch("launch-ready", {
    phase: "ready",
    cancelable: false,
    open: () => actions.push("open:session-ready"),
  });
  const queue = SessionLaunchQueue({ operations: [retrying, canceling, ready] });
  expect(isValidElement<any>(queue)).toBe(true);
  if (!isValidElement<any>(queue)) return;

  const rows = Children.toArray(queue.props.children).filter(isValidElement) as ReactElement<any>[];
  const retryButton = rowButtons(rows[0]).find((button) => button.props.label === "Retry");
  const cancelButton = rowButtons(rows[1]).find((button) => button.props.label === "Cancel");
  const openButton = rowButtons(rows[2]).find((button) => button.props.label === "Open");

  expect(retryButton?.props.isLoading).toBe(true);
  expect(queue.props.style).toEqual({
    maxHeight: "calc(var(--spacing-12) * 8)",
    overflowY: "auto",
  });
  expect(retryButton?.props["aria-label"]).toBe("Retry Alpha launch on Machine A");
  expect(cancelButton?.props["aria-label"]).toBe("Cancel Alpha launch on Machine A");
  expect(openButton?.props["aria-label"]).toBe("Open Alpha session on Machine A");
  expect(rows.every((row) => !row.props.onClick && !row.props.href)).toBe(true);
  retryButton?.props.onClick();
  cancelButton?.props.onClick();
  openButton?.props.onClick();
  expect(actions).toEqual(["retry:launch-retry", "cancel:launch-cancel", "open:session-ready"]);
});

test("a failed launch shows the daemon's provisioning stderr in its row", () => {
  // The daemon has always stored this detail and the UI has never shown it, so a
  // failed provision read "Session launch failed." and nothing more — the actual
  // cause only reachable by re-running the setup command by hand.
  const markup = renderToStaticMarkup(
    <SessionLaunchQueue
      operations={[
        launch("launch-failed", {
          phase: "failed",
          message: "Session launch failed.",
          error:
            "cd mobile && make ios-codegen (exit 2)\nError: Apollo Version Mismatch\nCLI version: 2.3.0",
        }),
      ]}
    />,
  );

  expect(markup).toContain("Apollo Version Mismatch");
  expect(markup).toContain("CLI version: 2.3.0");
});

test("a launch without daemon error detail renders no detail block", () => {
  const markup = renderToStaticMarkup(
    <SessionLaunchQueue operations={[launch("launch-ok", { phase: "queued" })]} />,
  );

  expect(markup).not.toContain("pre-wrap");
});
