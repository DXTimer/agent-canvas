import React from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { HStack, VStack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { SequencedRuntimeEvent, SessionDiffFile } from "@agent-canvas/shared";
import "@astryxdesign/theme-neutral/theme.css";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "../styles.css";
import { CodingComposer } from "./CodingComposer";
import { ReviewCodeView } from "./ReviewCodeView";
import { SessionRichView } from "./SessionRichView";
import { useConversationHistory } from "./use-conversation-history";
import type { SessionTimelineModel } from "../data/session-timeline-model";
const fallback: SessionTimelineModel = {
  entries: [],
  pendingApprovals: [],
  pendingUserInputs: [],
  activeTurn: false,
};
const metrics = {
  sidebarRenders: 0,
  timelineRenders: 0,
  frames: [] as number[],
  inputLatency: [] as number[],
  streamLatency: [] as number[],
  sentAt: 0,
  pendingFrame: 0,
};
Object.assign(window, { canvasPerf: metrics });
let previousFrame = 0;
const sample = (time: number) => {
  if (previousFrame) metrics.frames.push(time - previousFrame);
  previousFrame = time;
  requestAnimationFrame(sample);
};
requestAnimationFrame(sample);
const Sidebar = React.memo(function Sidebar() {
  metrics.sidebarRenders++;
  return (
    <VStack gap={0} width={180} isScrollable style={{ flexShrink: 0 }}>
      <Text type="label">Fleet · 1,000 sessions</Text>
      {Array.from({ length: 1000 }, (_, index) => (
        <Text key={index} type="supporting">
          Session {index + 1}
        </Text>
      ))}
    </VStack>
  );
});
function Conversation() {
  const [live, setLive] = React.useState<SequencedRuntimeEvent[]>([]);
  const history = useConversationHistory("perf", live, 0, fallback);
  metrics.timelineRenders++;
  React.useEffect(() => {
    const receive = (event: Event) => {
      const items = (event as CustomEvent<SequencedRuntimeEvent[]>).detail;
      setLive((current) => [...current, ...items].slice(-2048));
    };
    window.addEventListener("perf-stream", receive);
    return () => window.removeEventListener("perf-stream", receive);
  }, []);
  React.useLayoutEffect(() => {
    if (metrics.sentAt) {
      metrics.streamLatency.push(performance.now() - metrics.sentAt);
      metrics.sentAt = 0;
    }
  }, [history.model]);
  return (
    <VStack gap={2} height="100%">
      <StackItem size="fill" style={{ minHeight: 0, display: "flex", flexDirection: "column" }}>
        <SessionRichView sel={{ id: "perf", providerKind: "codex-cli", timeline: history.model }} />
      </StackItem>
      <CodingComposer draftKey="perf" onSubmit={async () => undefined} />
    </VStack>
  );
}
function Diff() {
  const file = React.useMemo<SessionDiffFile>(
    () => ({
      path: "src/large.ts",
      changeKind: "modified",
      binary: false,
      additions: 12000,
      deletions: 12000,
      hunks: [
        {
          header: "@@ -1,12000 +1,12000 @@",
          lines: Array.from({ length: 12000 }, (_, i) => [
            { kind: "del" as const, text: `export const value${i} = "old value ${i}";` },
            { kind: "add" as const, text: `export const value${i} = "new value ${i}";` },
          ]).flat(),
        },
      ],
    }),
    [],
  );
  return <ReviewCodeView file={file} onSelect={() => undefined} />;
}
createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme} mode="dark">
    <HStack gap={2} padding={2} height="100dvh">
      <Sidebar />
      <StackItem size="fill" style={{ minWidth: 0, minHeight: 0 }}>
        <Conversation />
      </StackItem>
      <VStack width={420} height="100%" style={{ flexShrink: 0 }}>
        <Diff />
      </VStack>
    </HStack>
  </Theme>,
);
document.addEventListener(
  "beforeinput",
  () => {
    const started = performance.now();
    requestAnimationFrame(() => metrics.inputLatency.push(performance.now() - started));
  },
  true,
);
