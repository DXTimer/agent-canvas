import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { TerminalSessionChrome } from "./TerminalSessionChrome";
import type { LatestReply } from "../speech/latest-reply";
import { SILENT_CONTROLLER, SpeechContext, type SpeechController } from "../speech/use-speech";

/**
 * The terminal has no message structure to hang a control off, so the toolbar
 * is where a listener working there reaches playback at all. These pin what it
 * offers, which is the whole point of the surface.
 */
const REPLY: LatestReply = { key: "session-1:4", text: "The tests pass." };

const sel = {
  id: "session-1",
  title: "Session",
  statusLabel: "Running",
  pullRequestSummary: { total: 0, merged: 0 },
};

function render(controller: Partial<SpeechController>, latestReply: LatestReply | null): string {
  return renderToStaticMarkup(
    <SpeechContext.Provider value={{ ...SILENT_CONTROLLER, isSupported: true, ...controller }}>
      <TerminalSessionChrome sel={sel} latestReply={latestReply} />
    </SpeechContext.Provider>,
  );
}

test("the toolbar offers the latest reply when nothing is playing", () => {
  expect(render({}, REPLY)).toContain("Read the latest reply aloud");
});

// A session that has not answered yet has nothing to play, and a button that
// does nothing is worse than no button.
test("no reply yet means no control", () => {
  expect(render({}, null)).not.toContain("Read the latest reply aloud");
});

test("a browser with no synthesiser is offered nothing", () => {
  expect(render({ isSupported: false }, REPLY)).not.toContain("Read the latest reply aloud");
});

// One player per session: a reply started from a bubble in the rich view keeps
// its controls here after switching to the terminal, rather than the toolbar
// offering to start a second one.
test("anything already playing takes over the toolbar as a full transport", () => {
  const markup = render({ speakingKey: "session-1:2" }, REPLY);

  expect(markup).not.toContain("Read the latest reply aloud");
  expect(markup).toContain("Pause reading");
  expect(markup).toContain("Back 15 seconds");
  expect(markup).toContain("Start this reply again");
});

test("a paused playback offers to continue rather than to pause", () => {
  const markup = render({ speakingKey: "session-1:2", isPaused: true }, REPLY);

  expect(markup).toContain("Continue reading");
  expect(markup).not.toContain("Pause reading");
});

// The wait has to name itself here for the same reason it does on a bubble: a
// rewrite is an agent turn, and a silent spinner reads as a hang.
test("preparing says which wait it is in, and stays interruptible", () => {
  const markup = render(
    { speakingKey: REPLY.key, isPreparing: true, preparingReason: "rewriting" },
    REPLY,
  );

  expect(markup).toContain("Rewriting this reply for listening…");
});
