import React from "react";
import { createRoot } from "react-dom/client";
import type { JSONContent } from "@tiptap/core";
import { RichComposerInput } from "./RichComposerInput";

function Fixture() {
  const [document, setDocument] = React.useState<JSONContent>();
  const [files, setFiles] = React.useState<Array<{ name: string; bytes: number }>>([]);
  return (
    <>
      <RichComposerInput
        document={document}
        onDocument={(value) => setDocument(value)}
        suggestions={[]}
        onTrigger={() => {}}
        onFiles={
          location.search
            ? undefined
            : (values) =>
                setFiles((previous) => [
                  ...previous,
                  ...values.map((file) => ({ name: file.name, bytes: file.size })),
                ])
        }
      />
      <output>{JSON.stringify(files)}</output>
    </>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
