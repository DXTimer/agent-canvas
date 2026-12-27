import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { SessionRichView } from "./SessionRichView";
import type { SessionTimelineModel, TimelineEntry } from "../data/session-timeline-model";
import { SILENT_CONTROLLER, SpeechContext } from "../speech/use-speech";

/**
 * The player is mounted above this view by `SessionDetailBody`, so the view has
 * to be given one here too. Only `isSupported` matters: it is what decides
 * whether a control is offered at all.
 */
function render(entries: TimelineEntry[]): string {
  const timeline: SessionTimelineModel = {
    entries,
    pendingApprovals: [],
    pendingUserInputs: [],
    activeTurn: false,
  };
  return renderToStaticMarkup(
    <SpeechContext.Provider value={{ ...SILENT_CONTROLLER, isSupported: true }}>
      <SessionRichView sel={{ id: "session-1", timeline }} />
    </SpeechContext.Provider>,
  );
}

test("a view with no player above it offers nothing, rather than a dead button", () => {
  const markup = renderToStaticMarkup(
    <SessionRichView
      sel={{
        id: "session-1",
        timeline: {
          entries: [{ kind: "message", role: "assistant", text: "The tests pass." }],
          pendingApprovals: [],
          pendingUserInputs: [],
          activeTurn: false,
        },
      }}
    />,
  );

  expect(markup).not.toContain("Read this reply aloud");
});

test("an assistant reply offers a listen control", () => {
  const markup = render([{ kind: "message", role: "assistant", text: "The tests pass." }]);

  expect(markup).toContain("Read this reply aloud");
});

test("prompts the reader wrote themselves are not offered aloud", () => {
  const markup = render([{ kind: "message", role: "user", text: "run the tests" }]);

  expect(markup).not.toContain("Read this reply aloud");
});

test("a reply that reduces to nothing spoken gets no control", () => {
  const markup = render([{ kind: "message", role: "assistant", text: "---" }]);

  expect(markup).not.toContain("Read this reply aloud");
});
