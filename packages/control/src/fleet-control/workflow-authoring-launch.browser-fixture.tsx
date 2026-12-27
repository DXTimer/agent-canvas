import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import { createRoot } from "react-dom/client";
import { FleetStore } from "../data/store";
import { WorkflowAuthoringWorkspace } from "./WorkflowAuthoringWorkspace";

// Keep the fleet list empty to exercise launch receipts arriving before snapshots.
createRoot(document.getElementById("root")!).render(
  <WorkflowAuthoringWorkspace
    approvalStore={new FleetStore()}
    proposalId="proposal"
    initialGoal="Author a workflow"
    providerInstances={[]}
    sessions={[]}
    onProposal={() => {}}
    onClose={() => {}}
    onSaved={() => {}}
  />,
);
