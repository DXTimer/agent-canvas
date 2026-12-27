import React from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import "@astryxdesign/theme-neutral/theme.css";
import { HStack, VStack, StackItem } from "@astryxdesign/core/Stack";
import { RightPanel } from "./RightPanel";
import "../styles.css";
import { CodingComposer } from "./CodingComposer";
import { SessionRichView } from "./SessionRichView";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";

const params = new URLSearchParams(location.search);
createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme} mode={params.get("theme") === "dark" ? "dark" : "light"}>
    <HStack
      gap={0}
      style={{
        height: "100vh",
        background: "var(--color-background-surface)",
        color: "var(--color-text-primary)",
      }}
      vAlign="stretch"
    >
      <StackItem size="fill">
        <VStack gap={3} padding={4} height="100%">
          <StackItem size="fill">
            <SessionRichView
              sel={{
                id: "review-fixture",
                providerKind: "codex-cli",
                timeline: {
                  entries: [
                    {
                      kind: "message",
                      id: "reply",
                      role: "assistant",
                      text: "I updated the greeting and kept the existing API. Review the change on the right before sending feedback.",
                    },
                  ],
                  pendingApprovals: [],
                  pendingUserInputs: [],
                  activeTurn: false,
                },
              }}
            />
          </StackItem>
          <CodingComposer
            draftKey="session:review-fixture"
            catalog={{
              models: [],
              commands: [],
              skills: [],
              configOptions: [],
              capabilities: { structuredInput: true },
            }}
            onSubmit={async (input) => {
              await fetch("/submitted", { method: "POST", body: JSON.stringify(input) });
            }}
          />
        </VStack>
      </StackItem>
      <RightPanel
        sel={{ id: "review-fixture", reviewAvailable: true }}
        activeTab="diff"
        width={420}
        availableTabs={["diff"]}
        onSetActiveTab={() => undefined}
        onSetWidth={() => undefined}
        onClose={() => undefined}
        autoFocusTerminal={false}
        onTerminalFocus={() => undefined}
        onRequestSessionListFocus={() => undefined}
      />
    </HStack>
  </Theme>,
);
