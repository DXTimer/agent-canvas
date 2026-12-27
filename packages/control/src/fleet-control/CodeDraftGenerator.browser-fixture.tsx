import React from "react";
import { createRoot } from "react-dom/client";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { VStack } from "@astryxdesign/core/Stack";
import { Button } from "@astryxdesign/core/Button";
import { TextInput } from "@astryxdesign/core/TextInput";
import { TextArea } from "@astryxdesign/core/TextArea";
import { CodeDraftGenerator } from "./CodeDraftGenerator";
function Fixture() {
  const [title, setTitle] = React.useState("Original"),
    [body, setBody] = React.useState("Original body"),
    [sessionId, setSessionId] = React.useState("session");
  return (
    <VStack gap={2}>
      <TextInput label="Title" value={title} onChange={setTitle} />
      <TextArea label="Body" value={body} onChange={setBody} />
      <CodeDraftGenerator
        sessionId={sessionId}
        kind="commit"
        draft={{ title, body }}
        loadContext={async () => ({ revision: "tree", text: "supplied diff" })}
        onGenerated={(result, original) => {
          setTitle((current) => (current === original.title ? result.title : current));
          setBody((current) => (current === original.body ? result.body : current));
        }}
      />
      <Button label="Switch session" onClick={() => setSessionId("other")} />
    </VStack>
  );
}
createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme}>
    <Fixture />
  </Theme>,
);
