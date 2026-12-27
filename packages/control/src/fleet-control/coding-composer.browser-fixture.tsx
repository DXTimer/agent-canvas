import React from "react";
import { createRoot } from "react-dom/client";
import { CodingComposer } from "./CodingComposer";
import { conversationClient } from "../data/client-conversation";
import { copyComposerAttachment } from "./composer-attachment-copy";

createRoot(document.getElementById("root")!).render(
  <CodingComposer
    draftKey="browser-rich"
    active
    catalog={{
      models: [{ id: "model", name: "Test model", reasoningEfforts: ["low", "high"] }],
      currentModel: "model",
      commands: [{ name: "review" }],
      skills: [{ name: "testing", path: "/skills/testing" }],
      configOptions: [],
      capabilities: {
        attachments: true,
        skills: true,
        structuredInput: true,
        modelSelection: true,
        planMode: true,
        steering: true,
      },
    }}
    searchContexts={async (trigger, query) =>
      (
        await (trigger === "@"
          ? conversationClient.paths("fixture", query)
          : conversationClient.pullRequests("fixture", query))
      ).contexts
    }
    upload={async (file) => (await conversationClient.upload("fixture", file)).attachment}
    copyAttachment={(attachment) =>
      copyComposerAttachment(
        attachment,
        async (file) => (await conversationClient.upload("fixture", file)).attachment,
      )
    }
    onSubmit={async (input, delivery, id) =>
      conversationClient.submit("fixture", input, delivery, id)
    }
  />,
);
