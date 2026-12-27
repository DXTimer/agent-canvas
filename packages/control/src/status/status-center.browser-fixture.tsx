import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { AppShell } from "@astryxdesign/core/AppShell";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { renderProductTopNav } from "../fleet-control/ProductTopNav";
import { renderSessionsView } from "../fleet-control/SessionsView";
import { CodingComposer } from "../fleet-control/CodingComposer";
import { WorkspaceConnectionBanner } from "../fleet-control/WorkspaceConnectionBanner";
import { StatusCenterProvider, StatusNotice } from "./StatusCenter";

function Fixture() {
  const [partial, setPartial] = useState(false);
  const [duplicate, setDuplicate] = useState(false);
  const [notice, setNotice] = useState(false);
  const [version, setVersion] = useState(1);
  const [receipt, setReceipt] = useState(0);
  const model = {
    viewRoot: false,
    viewSessions: true,
    viewWorkflows: false,
    viewProjects: false,
    viewFleet: false,
    viewCanvas: false,
    viewSources: false,
    viewLibrary: false,
    composing: true,
    bulkSelection: null,
    sessionSidepanelCollapsed: false,
    toggleSessionSidepanel: () => {},
    sessionListCount: 0,
    sessionHostFilter: null,
    query: "",
    onQuery: () => {},
    sessionSearchLoading: false,
    sessionSearchError: "",
    newSession: () => {},
    openPalette: () => {},
    sel: null,
    claimSessionListFocus: () => {},
    projectGroups: [],
    frequentRows: [],
    sessionsPageError: "",
    sessionHistoryHasMore: false,
    sessionsPageLoading: false,
    loadMoreSessions: () => {},
    showTerminal: false,
    bulkSessionNotice: notice ? { tone: "success", text: "Session action completed" } : null,
    dismissBulkSessionNotice: () => setNotice(false),
    fleetFreshness: partial ? { title: "One host is temporarily unreachable." } : null,
  };
  const action = <Button label="Retry issue" onClick={() => setReceipt(version)} />;
  return (
    <Theme theme={neutralTheme} mode="light">
      <StatusCenterProvider>
        <AppShell
          height="fill"
          contentPadding={0}
          topNav={renderProductTopNav(model, { collapsed: false, toggle: () => {} })}
        >
          <VStack height="100%" gap={0}>
            <HStack padding={3} gap={2} wrap="wrap">
              <Button label="Toggle partial result" onClick={() => setPartial(!partial)} />
              <Button label="Toggle completion" onClick={() => setNotice(!notice)} />
              <Button label="Toggle duplicate" onClick={() => setDuplicate(!duplicate)} />
              <Button label="Update action" onClick={() => setVersion(version + 1)} />
              <output data-receipt>{receipt}</output>
            </HStack>
            <WorkspaceConnectionBanner />
            {partial && (
              <StatusNotice
                source="Test issue"
                status="warning"
                title="Retryable issue"
                endContent={action}
              />
            )}
            {partial && duplicate && (
              <StatusNotice
                source="Test issue"
                status="warning"
                title="Retryable issue"
                endContent={action}
              />
            )}
            {renderSessionsView(model, {
              renderCompose: () => (
                <VStack padding={4} data-workspace-content>
                  <CodingComposer
                    draftKey="status-center-test"
                    inputLabel="Status test message"
                    catalog={{
                      models: [],
                      skills: [],
                      commands: [],
                      configOptions: [],
                      capabilities: {},
                    }}
                    onSubmit={async () => {
                      throw new Error("Network interrupted. Your draft is kept.");
                    }}
                  />
                </VStack>
              ),
              renderTerminal: () => null,
            })}
          </VStack>
        </AppShell>
      </StatusCenterProvider>
    </Theme>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Fixture />
  </StrictMode>,
);
