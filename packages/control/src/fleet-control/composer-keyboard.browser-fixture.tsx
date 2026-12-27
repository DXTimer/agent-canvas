import React from "react";
import { createRoot } from "react-dom/client";
import { CodingComposer } from "./CodingComposer";
import { VStack } from "@astryxdesign/core/Stack";
import { Button } from "@astryxdesign/core/Button";
import type { ConversationAttachment, ConversationSubmission } from "@agent-canvas/shared";
function Fixture() {
  const [blocked, setBlocked] = React.useState(false);
  const [steering, setSteering] = React.useState(true);
  const [events, setEvents] = React.useState<unknown[]>([]);
  const [uploadPending, setUploadPending] = React.useState(false);
  const finishUpload = React.useRef<(() => void) | undefined>(undefined);
  const [submissions, setSubmissions] = React.useState<ConversationSubmission[]>(
    ["newer", "older"].map((id, index) => ({
      id,
      sessionId: "fixture",
      input: { text: id },
      state: "queued",
      createdAt: `2026-09-20T00:00:0${1 - index}Z`,
      updatedAt: "2026-09-20T00:00:00Z",
    })),
  );
  return (
    <VStack gap={2}>
      <Button label="Toggle interactions" onClick={() => setBlocked(!blocked)} />
      <Button label="Toggle steering" onClick={() => setSteering(!steering)} />
      <Button
        label="Finish upload"
        isDisabled={!uploadPending}
        onClick={() => finishUpload.current?.()}
      />
      <CodingComposer
        draftKey="keyboard"
        promptHistory={
          new URLSearchParams(location.search).has("loaded")
            ? ["Loaded native newest", "Loaded native older"]
            : undefined
        }
        active
        interactionsPending={blocked}
        catalog={{
          models: [],
          skills: [],
          commands: [],
          configOptions: [],
          capabilities: { attachments: true, steering },
        }}
        submissions={submissions}
        onSendNow={async (id) => {
          setEvents((value) => [...value, { queued: id }]);
          setSubmissions((value) => value.filter((item) => item.id !== id));
        }}
        upload={(file) =>
          new Promise<ConversationAttachment>((resolve) => {
            setUploadPending(true);
            finishUpload.current = () => {
              setUploadPending(false);
              resolve({
                id: "upload",
                type: "resource",
                name: file.name,
                url: "/api/sessions/fixture/conversation/attachments/upload",
              });
            };
          })
        }
        onSubmit={async (input, delivery) => {
          setEvents((value) => [...value, { input, delivery }]);
        }}
      />
      <output>{JSON.stringify(events)}</output>
    </VStack>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
