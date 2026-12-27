import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppShell } from "@astryxdesign/core/AppShell";
import { Button } from "@astryxdesign/core/Button";
import { HStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { WorkflowsView } from "./WorkflowsView";
import type { WorkflowTab } from "./workflow-tabs";

// Render the real workflow surface inside a viewport-bounded shell.
// Budget: top navigation 48px; existing run list 320px, attention 360px, details fill.
function Fixture() {
  const [runId, setRunId] = useState<string | undefined>("long-run");
  const [workflowTab, setWorkflowTab] = useState<WorkflowTab | undefined>("runs");
  const [result, setResult] = useState("");
  return (
    <AppShell
      height="fill"
      contentPadding={0}
      topNav={
        <HStack height="var(--spacing-12)" gap={2} padding={2} vAlign="center">
          <Button label="Fixture long run" onClick={() => setRunId("long-run")} />
          <Button label="Fixture short run" onClick={() => setRunId("short-run")} />
          <Button label="Fixture slow run" onClick={() => setRunId("slow-run")} />
          <Text id="interaction-result">{result}</Text>
        </HStack>
      }
    >
      <WorkflowsView
        workflowId="scroll-workflow"
        workflowRunId={runId}
        contexts={[]}
        providerInstances={[]}
        sessions={[]}
        onSelectWorkflow={() => undefined}
        onSelectWorkflowExtraction={() => undefined}
        onSelectWorkflowRun={setRunId}
        onOpenSession={(id) => setResult(`session:${id}`)}
        workflowTab={workflowTab}
        onSelectWorkflowTab={setWorkflowTab}
      />
    </AppShell>
  );
}
createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme} mode="light">
    <Fixture />
  </Theme>,
);
