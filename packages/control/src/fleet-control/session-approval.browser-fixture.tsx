import { useEffect, useState, useSyncExternalStore } from "react";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import { createRoot } from "react-dom/client";
import { Button } from "@astryxdesign/core/Button";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { FleetStore } from "../data/store";
import { deriveSessionTimeline } from "../data/session-timeline-model";
import { ComposerApprovalPanel } from "./ComposerApprovalPanel";
import { respondToApproval } from "./session-controller-methods";

// Mounted production store/controller/composer; the server supplies local fixtures.
const store = new FleetStore();
function Fixture() {
  const [id, setId] = useState("s1");
  useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.version,
  );
  useEffect(() => {
    store.connect();
    return () => store.disconnect();
  }, []);
  useEffect(() => {
    void store.seedRuntimeEvents(id);
  }, [id]);
  const controller = { store, state: { selectedId: id } } as unknown as Parameters<
    typeof respondToApproval
  >[0];
  return (
    <VStack gap={3}>
      <Text>{`Selected ${id}`}</Text>
      <Button
        label="Switch session"
        onClick={() => setId((current) => (current === "s1" ? "s2" : "s1"))}
      />
      <Button label="Refresh approvals" onClick={() => void store.seedRuntimeEvents(id)} />
      <ComposerApprovalPanel
        sel={{
          id,
          approvalRecovery: store.approvalRecovery[id],
          refreshApprovals: () => store.seedRuntimeEvents(id),
          capabilities: { structuredApprovals: true },
          timeline: deriveSessionTimeline(
            store.snapshot.runtimeEvents[id] ?? [],
            undefined,
            store.snapshot.approvalLifecycles?.[id] ?? [],
          ),
          respondToApproval: (
            requestId: string,
            decision: "allow" | "deny",
            note: string | undefined,
            identity: Parameters<typeof respondToApproval>[5],
          ) => respondToApproval(controller, id, requestId, decision, note, identity),
        }}
      />
    </VStack>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
