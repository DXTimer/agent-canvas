import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionRichView } from "./SessionRichView";
import type { SessionTimelineModel, TimelineEntry } from "../data/session-timeline-model";

function timeline(entries: TimelineEntry[]): SessionTimelineModel {
  return { entries, pendingApprovals: [], pendingUserInputs: [], activeTurn: false };
}

function render(entries: TimelineEntry[]): string {
  return renderToStaticMarkup(
    <SessionRichView sel={{ id: "session-1", timeline: timeline(entries) }} />,
  );
}

// A conductor briefing arrives as one enormous user message. Left unclamped it
// pushes the agent's reply — the thing the reader opened the session for — off
// the bottom of the view.
const CONDUCTOR_BRIEFING = Array.from(
  { length: 40 },
  (_, index) => `Directive ${index + 1}: hold the line on the initiative scope.`,
).join("\n");

test("a long user prompt collapses behind a line-count toggle", () => {
  const markup = render([{ kind: "message", role: "user", text: CONDUCTOR_BRIEFING }]);

  expect(markup).toContain("session-message-clamp-astryx");
  expect(markup).toContain("Show all 40 lines");
});

test("a short user prompt renders in full", () => {
  const markup = render([{ kind: "message", role: "user", text: "rerun the failing test" }]);

  expect(markup).not.toContain("session-message-clamp-astryx");
  expect(markup).not.toContain("Show all");
});

test("assistant replies are never clamped", () => {
  const markup = render([{ kind: "message", role: "assistant", text: CONDUCTOR_BRIEFING }]);

  expect(markup).not.toContain("session-message-clamp-astryx");
  expect(markup).toContain("Directive 40");
});
