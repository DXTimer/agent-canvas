import { MaestroHome } from "./MaestroHome";
import { AppShell } from "@astryxdesign/core/AppShell";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import type { HostRecord } from "@agent-canvas/shared";
import { useRef, useState } from "react";
import type { SideNavImperativeCollapseHandle } from "@astryxdesign/core/SideNav";
import { readNavigationCollapsed, WorkspaceSideNav } from "./WorkspaceSideNav";
import { WorkspaceSurface } from "./WorkspaceSurface";
import { WorkspaceConnectionBanner } from "./WorkspaceConnectionBanner";
import { Layout, LayoutContent } from "@astryxdesign/core/Layout";
import { VStack } from "@astryxdesign/core/Stack";
import { renderAddProjectDialog } from "../dialogs/AddProjectDialog";
import { renderForkSessionDialog } from "../dialogs/ForkSessionDialog";
import { renderSessionRelocationDialog } from "../dialogs/SessionRelocationDialog";
import { renderMcpEditorDialog } from "../dialogs/McpEditorDialog";
import { renderRegisterHostDialog } from "../dialogs/RegisterHostDialog";
import { renderCanvasDetailView } from "./CanvasDetailView";
import { renderCanvasWorkspaceView } from "./CanvasWorkspaceView";
import { renderCommandPalette } from "./CommandPalette";
import { renderComposerMenu } from "./ComposerMenu";
import { renderComposeView } from "./ComposeView";
import { renderFleetView } from "./FleetView";
import { renderInsightsView } from "./InsightsView";
import { renderLibraryMcpDetailView } from "./LibraryMcpDetailView";
import { renderLibraryMcpPanel } from "./LibraryMcpPanel";
import { renderLibraryBundlePage } from "./LibraryBundlePage";
import { renderLibraryBundlesPanel } from "./LibraryBundlesPanel";
import { renderLibrarySkillsBoardPanel } from "./LibrarySkillsBoard";
import { renderLibrarySkillDetailView } from "./LibrarySkillDetailView";
import { renderLibrarySourceIcon } from "./LibrarySourceIcon";
import { renderLibraryView } from "./LibraryView";
import { renderProjectsView } from "./ProjectsView";
import { renderProductTopNav } from "./ProductTopNav";
import { SettingsPage } from "./SettingsPage";
import { renderSecretsView } from "./SecretsView";
import { renderSessionsView } from "./SessionsView";
import { renderTerminalView } from "./TerminalView";
import { renderSourceBrowserView } from "./SourceBrowserView";
import { WorkflowWorkspaceView } from "./WorkflowWorkspaceView";
import { AutomationsView } from "../automations/AutomationsView";
import type { State } from "./types";

/* eslint-disable @typescript-eslint/no-explicit-any */

type FleetControlRenderController = {
  state: State;
  closeMcpEditor: () => void;
  deleteEditingMcp: () => unknown;
  submitMcpEditor: () => unknown;
  setState: (patch: any) => void;
};

export function renderFleetControlFrame(controller: FleetControlRenderController, v: any) {
  return <FleetControlFrame controller={controller} v={v} />;
}

function FleetControlFrame({
  controller,
  v,
}: {
  controller: FleetControlRenderController;
  v: any;
}) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [navigationCollapsed, setNavigationCollapsed] = useState(readNavigationCollapsed);
  const navigationHandle = useRef<SideNavImperativeCollapseHandle>(null);
  const changeNavigationCollapsed = (value: boolean) => {
    setNavigationCollapsed(value);
    try {
      localStorage.setItem("agent-canvas.navigationCollapsed", String(value));
    } catch {
      /* Storage may be disabled. */
    }
  };
  const localHost = (v.sourceHosts as HostRecord[]).find((host) => host.reachableVia === "local");
  const needsProviderSetup =
    localHost &&
    !localHost.capabilities.some(
      (capability) =>
        capability.available &&
        ["runtime.claude-code", "runtime.codex-cli"].includes(capability.id),
    );
  // Frame: 280px resizable navigation (48px collapsed) | remaining workspace.
  // At 768px and below, AppShell uses an edge-to-edge surface and a nav drawer.
  return (
    <AppShell
      variant="elevated"
      height="fill"
      contentPadding={0}
      topNav={renderProductTopNav(v, {
        collapsed: navigationCollapsed,
        // Use SideNav's toggle so its saved resize width expands with the labels.
        toggle: () => navigationHandle.current?.getCollapseState()?.toggle(),
      })}
      sideNav={
        <WorkspaceSideNav
          v={v}
          onNavigate={() => setMobileOpen(false)}
          collapsed={navigationCollapsed}
          onCollapsedChange={changeNavigationCollapsed}
          handleRef={navigationHandle}
        />
      }
      mobileNav={{ breakpoint: "md", isOpen: mobileOpen, onOpenChange: setMobileOpen }}
    >
      <Layout
        height="fill"
        content={
          <LayoutContent padding={0} isScrollable={false}>
            <VStack className="product-workspace" height="100%" gap={0}>
              <WorkspaceConnectionBanner />
              {needsProviderSetup && (
                <StatusNotice
                  source="Provider setup"
                  container="section"
                  status="info"
                  title="Set up a provider on this Mac"
                  description="Install Claude Code or Codex and sign in to start local sessions. Remote hosts remain available."
                  endContent={
                    <Button
                      label="Open setup guide"
                      variant="secondary"
                      onClick={() => v.settings.select("providers")}
                    />
                  }
                />
              )}
              {v.settings.section && <SettingsPage settings={v.settings} library={v.lib} />}
              {v.viewRoot && <MaestroHome onOpenSettings={() => v.settings.select("root")} />}
              <WorkspaceSurface visible={v.viewSessions}>
                {renderSessionsView(v, {
                  renderCompose: renderComposeView,
                  renderTerminal: renderTerminalView,
                })}
              </WorkspaceSurface>
              <WorkspaceSurface visible={v.viewWorkflows}>
                <WorkflowWorkspaceView
                  approvalStore={v.workflowApprovalStore}
                  procedureRunId={v.procedureRunId || undefined}
                  workflowSection={v.workflowSection}
                  onSelectSection={v.selectWorkflowSection}
                  pullRequests={v.workflowPullRequests}
                  onSelectProcedureRun={v.selectProcedureRun}
                  workflowRunId={v.workflowRunId || undefined}
                  workflowId={v.workflowId || undefined}
                  workflowExtractionId={v.workflowExtractionId || undefined}
                  workflowTab={v.workflowTab}
                  onSelectWorkflowTab={v.selectWorkflowTab}
                  contexts={v.workflowContexts}
                  providerInstances={v.providerInstances}
                  sessions={v.workflowSessions}
                  onSelectWorkflow={v.selectWorkflow}
                  onSelectWorkflowExtraction={v.selectWorkflowExtraction}
                  onSelectWorkflowRun={v.selectWorkflowRun}
                  onOpenSession={v.openWorkflowSession}
                />
              </WorkspaceSurface>
              {v.viewAutomations && (
                <AutomationsView
                  resources={{
                    hosts: v.sourceHosts,
                    contexts: v.workflowContexts,
                    instances: v.providerInstances,
                    sessions: v.workflowSessions,
                    ...v.automationLibrary,
                  }}
                  heartbeatSessionId={controller.state.automationHeartbeatSessionId}
                  onHeartbeatConsumed={() =>
                    controller.setState({ automationHeartbeatSessionId: undefined })
                  }
                  onOpenSession={v.openWorkflowSession}
                />
              )}
              <WorkspaceSurface visible={v.viewProjects}>
                {() =>
                  renderProjectsView({
                    v,
                    renderSecrets: renderSecretsView,
                  })
                }
              </WorkspaceSurface>
              <WorkspaceSurface visible={v.viewFleet}>{() => renderFleetView(v)}</WorkspaceSurface>
              <WorkspaceSurface visible={v.viewCanvas}>
                {() =>
                  renderCanvasWorkspaceView({
                    v,
                    renderDetail: renderCanvasDetailView,
                  })
                }
              </WorkspaceSurface>
              <WorkspaceSurface visible={v.viewSources}>
                {() =>
                  renderSourceBrowserView({
                    hosts: v.sourceHosts,
                    sourceId: v.sourceId,
                    onSelectSource: v.selectSource,
                    onOpenSettings: v.openSettingsSection,
                  })
                }
              </WorkspaceSurface>
              <WorkspaceSurface visible={v.viewLibrary}>
                {() =>
                  renderLibraryView(v, {
                    renderSkillsBoard: renderLibrarySkillsBoard,
                    renderSkillDetail: renderLibrarySkillDetailView,
                    renderMcpBoard: renderLibraryMcpBoard,
                    renderMcpDetail: renderLibraryMcpDetailView,
                    renderBundles: renderLibraryBundlesPanel,
                    renderBundleDetail: renderLibraryBundlePage,
                  })
                }
              </WorkspaceSurface>
              <WorkspaceSurface visible={v.viewInsights}>
                {() => renderInsightsView(v)}
              </WorkspaceSurface>
            </VStack>
          </LayoutContent>
        }
      />
      {v.composerMenuOpen && renderComposerMenu(v)}
      {v.paletteOpen && renderCommandPalette(v)}
      {v.forkOpen && renderForkSessionDialog(v)}
      {v.relocation.open && renderSessionRelocationDialog(v)}
      {v.addProjectOpen && renderAddProjectDialog(v)}
      {controller.state.mcpEditorOpen && renderMcpEditor(controller, v)}
      {v.registerOpen && renderRegisterHostDialog(v)}
    </AppShell>
  );
}

function renderLibrarySkillsBoard(lib: any) {
  return renderLibrarySkillsBoardPanel({
    lib,
    renderSourceIcon: renderLibrarySourceIcon,
  });
}

function renderLibraryMcpBoard(lib: any) {
  return renderLibraryMcpPanel({
    lib,
    renderSourceIcon: renderLibrarySourceIcon,
  });
}

function renderMcpEditor(controller: FleetControlRenderController, v: any) {
  return renderMcpEditorDialog({
    v,
    st: controller.state,
    closeMcpEditor: () => controller.closeMcpEditor(),
    deleteEditingMcp: () => controller.deleteEditingMcp(),
    submitMcpEditor: () => controller.submitMcpEditor(),
    setState: (patch) => controller.setState(patch),
  });
}
