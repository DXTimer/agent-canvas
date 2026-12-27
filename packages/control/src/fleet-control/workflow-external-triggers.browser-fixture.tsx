import { createRoot } from "react-dom/client";
import { WorkflowExternalTriggersPanel } from "./WorkflowExternalTriggersPanel";

createRoot(document.getElementById("root")!).render(
  <WorkflowExternalTriggersPanel workflowId="" onOpenRun={() => undefined} />,
);
