import React from "react";
import { createRoot } from "react-dom/client";
import { SessionCodingComposer } from "./SessionCodingComposer";
import { useConversationHistory } from "./use-conversation-history";
import { DesktopActivity } from "../DesktopActivity";
import { desktopActivityVisible } from "../desktop-activity";
const fallback = { entries: [], pendingApprovals: [], pendingUserInputs: [], activeTurn: false };
function Fixture() {
  const renders = React.useRef(0);
  renders.current += 1;
  const [id, setId] = React.useState("");
  React.useEffect(() => {
    const select = (event: Event) => setId((event as CustomEvent<string>).detail);
    window.addEventListener("select-test-session", select);
    return () => window.removeEventListener("select-test-session", select);
  }, []);
  const history = useConversationHistory(id, [], 0, fallback);
  return (
    <>
      <output data-renders={renders.current}>
        {history.model.entries
          .map((entry) => (entry.kind === "message" ? entry.text : ""))
          .join("|")}
      </output>
      <SessionCodingComposer
        sel={{
          id,
          timeline: history.model,
          providerKind: "codex-cli",
          sendFollowUp: async () => {},
        }}
      />
    </>
  );
}
Object.assign(window, { isTestWorkspaceVisible: desktopActivityVisible });
createRoot(document.getElementById("root")!).render(
  <DesktopActivity>
    <Fixture />
  </DesktopActivity>,
);
