import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { VStack, StackItem } from "@astryxdesign/core/Stack";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import "../styles.css";
import { CodingComposer } from "./CodingComposer";
import { SessionRichView } from "./SessionRichView";
import { renderSessionsView } from "./SessionsView";
import { Button } from "@astryxdesign/core/Button";
import { AppShell } from "@astryxdesign/core/AppShell";
import { renderProductTopNav } from "./ProductTopNav";
import { SideNav, SideNavItem, SideNavSection } from "@astryxdesign/core/SideNav";

// Real production components and theme; controlled content proves layout only.
const params = new URLSearchParams(location.search);
const initial = params.has("initial");
function Content() {
  return (
    <VStack
      gap={3}
      padding={3}
      height="100vh"
      style={{ background: "var(--color-background-surface)", color: "var(--color-text-primary)" }}
    >
      <StackItem size="fill" style={{ display: "flex", flexDirection: "column" }}>
        <SessionRichView
          sel={{
            id: "width",
            providerKind: "codex-cli",
            timeline: {
              entries: [
                {
                  kind: "message",
                  id: "question",
                  role: "user",
                  text: "Keep the conversation and composer centered, with a readable width on wide screens.",
                },
                {
                  kind: "message",
                  id: "answer",
                  role: "assistant",
                  text: "The reading column uses a shared width budget. It shrinks to the available space on small screens, while keeping the existing review panel behavior.\n\n- Messages remain readable.\n- The composer keeps its model and context controls.",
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
        draftKey={initial ? "initial:width" : "session:width"}
        sendLabel={initial ? "Start task" : "Send"}
        catalog={{
          models: [
            { id: "model", name: "Selected model", reasoningEfforts: ["low", "medium", "high"] },
          ],
          currentModel: "model",
          skills: [],
          commands: [],
          configOptions: [],
          capabilities: { structuredInput: true, modelSelection: true, planMode: true },
        }}
        onSubmit={async () => undefined}
      />
    </VStack>
  );
}

// Controlled navigation state exercises the real session shell and editor. It
// makes no claim about terminal/provider operation.
function SessionsFixture() {
  const [collapsed, setCollapsed] = useState(params.has("collapsed"));
  const [region, setRegion] = useState("list");
  const [selection, setSelection] = useState("width");
  const [composing, setComposing] = useState(false);
  const [query, setQuery] = useState("");
  const select = (id: string) => {
    setSelection(id);
    setComposing(false);
    setRegion("list");
  };
  const content = renderSessionsView(
    {
      sel: { id: selection, name: "Responsive conversation" },
      composing,
      showTerminal: !composing,
      sessionSidepanelCollapsed: collapsed,
      sessionKeyboardRegion: region,
      toggleSessionSidepanel: () => setCollapsed((value) => !value),
      claimSessionListFocus: () => setRegion("list"),
      claimSessionTerminalFocus: () => setRegion("terminal"),
      focusSessionList: () => {
        setRegion("list");
        setCollapsed(false);
      },
      sessionListCount: 2,
      query,
      onQuery: (event: { target: { value: string } }) => setQuery(event.target.value),
      newSession: () => setComposing(true),
      projectGroups: [
        {
          label: "Layout acceptance",
          count: 2,
          statuses: [
            {
              key: "idle",
              label: "Idle",
              status: "idle",
              count: 2,
              rows: ["width", "another"].map((id) => ({
                id,
                optionId: `session-option-${id}`,
                selected: selection === id,
                name: id === "width" ? "First conversation" : "Another conversation",
                onSelect: () => select(id),
              })),
            },
          ],
        },
      ],
    },
    {
      renderCompose: () => <Content />,
      renderTerminal: (v) => (
        <VStack height="100%" gap={0} onFocusCapture={v.claimSessionTerminalFocus}>
          <Button label="Back to sessions" onClick={v.focusSessionList} />
          <Content />
        </VStack>
      ),
    },
  );
  return (
    <AppShell
      height="fill"
      contentPadding={0}
      variant="surface"
      mobileNav={{ breakpoint: "md" }}
      sideNav={
        <SideNav>
          <SideNavSection title="Workspace">
            <SideNavItem label="All sessions" onClick={() => undefined} />
          </SideNavSection>
        </SideNav>
      }
      topNav={renderProductTopNav(
        {
          viewRoot: false,
          viewSessions: true,
          viewWorkflows: false,
          viewProjects: false,
          viewFleet: false,
          viewCanvas: false,
          viewSources: false,
          viewLibrary: false,
          sel: { name: "Responsive conversation" },
          composing,
          bulkSelection: null,
          sessionSidepanelCollapsed: collapsed,
          toggleSessionSidepanel: () => setCollapsed((value) => !value),
          openPalette: () => undefined,
          newSession: () => setComposing(true),
        },
        { collapsed: false, toggle: () => undefined },
      )}
    >
      {content}
    </AppShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme} mode={params.get("theme") === "dark" ? "dark" : "light"}>
    {params.has("sessions") ? <SessionsFixture /> : <Content />}
  </Theme>,
);
