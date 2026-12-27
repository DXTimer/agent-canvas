import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@astryxdesign/core/Button";
import { VStack } from "@astryxdesign/core/Stack";
import { WorkflowsView } from "./WorkflowsView";
import type { WorkflowTab } from "./workflow-tabs";

// Mounted UI with HTTP test responses; not daemon/provider acceptance.
function Fixture() {
  const [workflowId, setWorkflowId] = useState<string | undefined>("invalid-v4");
  const [workflowTab, setWorkflowTab] = useState<WorkflowTab | undefined>("build");
  return (
    <VStack gap={2}>
      <Button label="Fixture select other" onClick={() => setWorkflowId("other")} />
      <Button label="Fixture select invalid" onClick={() => setWorkflowId("invalid-v4")} />
      <WorkflowsView
        workflowId={workflowId}
        contexts={[]}
        providerInstances={[]}
        sessions={[]}
        onSelectWorkflow={setWorkflowId}
        onSelectWorkflowExtraction={() => undefined}
        onSelectWorkflowRun={() => undefined}
        workflowTab={workflowTab}
        onSelectWorkflowTab={setWorkflowTab}
      />
    </VStack>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
