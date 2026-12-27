import React from "react";
import { createRoot } from "react-dom/client";
import { Button, VStack } from "@astryxdesign/core";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import "@astryxdesign/theme-neutral/theme.css";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { deriveSessionTimeline } from "../data/session-timeline-model";
import { SessionRichView } from "./SessionRichView";
const base = {
  sessionId: "hook-fixture",
  providerInstanceId: "claude",
  providerKind: "claude-code" as const,
  threadId: "native-thread",
  turnId: "native-turn",
  timestamp: "2026-09-20",
};
function Fixture() {
  const [finished, setFinished] = React.useState(false);
  const events: RuntimeEvent[] = [
    { ...base, type: "turn_started" },
    {
      ...base,
      type: "message_chunk",
      itemId: "answer",
      role: "assistant",
      text: "The assistant answer is ready.",
      contentMode: "snapshot",
    },
    {
      ...base,
      type: "hook_activity",
      hookId: "native-stop-hook",
      eventName: "Stop",
      status: "running",
    },
    ...(finished
      ? [
          {
            ...base,
            type: "hook_activity" as const,
            hookId: "native-stop-hook",
            eventName: "Stop",
            status: "failed" as const,
            exitCode: 1,
          },
          { ...base, type: "turn_finished" as const, stopReason: "success" },
        ]
      : []),
  ];
  return (
    <VStack padding={4} gap={3}>
      <SessionRichView
        sel={{
          id: "hook-fixture",
          providerKind: "claude-code",
          timeline: deriveSessionTimeline(events),
        }}
      />
      <Button label="Receive native hook response" onClick={() => setFinished(true)} />
    </VStack>
  );
}
createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme} mode="dark">
    <Fixture />
  </Theme>,
);
