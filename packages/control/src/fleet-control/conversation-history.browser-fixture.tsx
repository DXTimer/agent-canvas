import React from "react";
import { createRoot } from "react-dom/client";
import { useConversationHistory } from "./use-conversation-history";
import { ConversationAnswerReceipt } from "./ConversationAnswerReceipt";
const fallback = {
  entries: [
    { kind: "message" as const, role: "assistant" as const, text: "REWOUND AUDIT MESSAGE" },
  ],
  pendingApprovals: [],
  pendingUserInputs: [],
  activeTurn: false,
};
function Fixture() {
  const history = useConversationHistory(location.pathname.slice(1) || "current", [], 0, fallback);
  return (
    <>
      <output>
        {history.model.entries
          .map((entry) => (entry.kind === "message" ? entry.text : ""))
          .join("|")}
      </output>
      {history.model.entries.map((entry) =>
        entry.kind === "user_input_response" ? (
          <ConversationAnswerReceipt
            key={entry.requestId}
            sessionId="receipt"
            requestId={entry.requestId}
            response={entry.response}
          />
        ) : null,
      )}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
