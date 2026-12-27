import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@astryxdesign/core/Button";
import { VStack } from "@astryxdesign/core/Stack";
import { TerminalInputBar } from "./TerminalInputBar";
import { sendFollowUpAction } from "./session-actions";

// UI/HTTP fixture only; no provider execution is implied.
function Fixture() {
  const [id, setId] = useState("session-one");
  return (
    <VStack gap={2}>
      <Button label="Fixture select second session" onClick={() => setId("session-two")} />
      <TerminalInputBar
        sel={{
          id,
          inputHint: "Send a message",
          sendFollowUp: (text: string) =>
            sendFollowUpAction({
              sessionId: id,
              text,
              applySession: () => undefined,
              applyEvent: () => undefined,
              reloadStore: async () => undefined,
            }),
        }}
      />
    </VStack>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
