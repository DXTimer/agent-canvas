import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import "../styles.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { VStack } from "@astryxdesign/core/Stack";
import {
  WorkflowGraphEditor,
  type WorkflowGraphNode,
  type WorkflowGraphEdge,
  type WorkflowGraphSelection,
} from "./WorkflowGraphEditor";

// Rendering/interaction coverage only; no provider or harness acceptance is implied.
const reference = "00000000-0000-4000-8000-000000000001";
const initialNodes: WorkflowGraphNode[] = [
  {
    id: "prepare",
    title: "Record the release configuration",
    kind: "script",
    summary: `${reference}:release-host-bun@1 · ${reference}:prepare-release-config`,
    position: { x: 80, y: 120 },
  },
  {
    id: "fold",
    title: "Fold merged PRs into the release plan",
    kind: "event_loop",
    summary: "2 persistent event handlers",
    position: { x: 440, y: 120 },
  },
  {
    id: "release",
    title: "Tag and deploy the approved release",
    kind: "script",
    summary: `${reference}:release-host-bun@1 · ${reference}:execute-release`,
    position: { x: 800, y: 120 },
  },
];
const initialEdges: WorkflowGraphEdge[] = [
  {
    id: "dependency",
    sourceId: "prepare",
    targetId: "fold",
    label: "depends on",
    kind: "dependency",
  },
  {
    id: "worktree",
    sourceId: "prepare",
    targetId: "release",
    label: "worktreeRoot → worktreeRoot",
    kind: "binding",
  },
  ...["approvedReleaseTag", "releaseTag", "commitSha"].map((port) => ({
    id: port,
    sourceId: "fold",
    targetId: "release",
    label: `${port} → ${port}`,
    kind: "binding" as const,
  })),
];

function Fixture() {
  const [nodes, setNodes] = useState(initialNodes);
  const [edges, setEdges] = useState(initialEdges);
  const [selection, setSelection] = useState<WorkflowGraphSelection>();
  return (
    <Theme
      theme={neutralTheme}
      mode={new URLSearchParams(location.search).has("light") ? "light" : "dark"}
    >
      <VStack height="100dvh" gap={0}>
        <WorkflowGraphEditor
          nodes={nodes}
          edges={edges}
          selection={selection}
          callbacks={{
            onSelect: setSelection,
            onAddNode: (node) =>
              setNodes((current) => [...current, { ...node, id: `added-${current.length}` }]),
            onRemoveNode: (id) => {
              setNodes((current) => current.filter((node) => node.id !== id));
              setEdges((current) =>
                current.filter((edge) => edge.sourceId !== id && edge.targetId !== id),
              );
            },
            onMoveNode: (id, position) =>
              setNodes((current) =>
                current.map((node) => (node.id === id ? { ...node, position } : node)),
              ),
            onConnect: (edge) =>
              setEdges((current) => [...current, { ...edge, id: `edge-${current.length}` }]),
            onDisconnect: (id) => setEdges((current) => current.filter((edge) => edge.id !== id)),
            onReconnect: (id, endpoints) =>
              setEdges((current) =>
                current.map((edge) => (edge.id === id ? { ...edge, ...endpoints } : edge)),
              ),
          }}
        />
      </VStack>
    </Theme>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
