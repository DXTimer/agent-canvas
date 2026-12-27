import { MessageSquare, PanelLeft, PanelLeftOpen, Plus, Search } from "lucide-react";
import { useOpenMaestroConversation } from "./MaestroConversationShell";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { HStack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TopNav } from "@astryxdesign/core/TopNav";
import { isDesktop } from "../platform";
import { AgentCanvasLogo } from "../ui/AgentCanvasLogo";
import { TruncatedText } from "../ui/TruncatedText";
import { StatusCenterControl } from "../status/StatusCenter";
import type { FleetControlRenderModel } from "./fleet-control-render-model";
type NavigationControls = { collapsed: boolean; toggle(): void };
type TopNavModel = Pick<
  FleetControlRenderModel,
  | "openPalette"
  | "newSession"
  | "viewRoot"
  | "viewSessions"
  | "viewWorkflows"
  | "viewProjects"
  | "viewFleet"
  | "viewCanvas"
  | "viewSources"
  | "viewLibrary"
  | "composing"
  | "bulkSelection"
  | "sessionSidepanelCollapsed"
  | "toggleSessionSidepanel"
> &
  Partial<Pick<FleetControlRenderModel, "viewInsights" | "viewAutomations" | "settings">> & {
    sel?: { name: string } | null;
  };

export function renderProductTopNav(v: TopNavModel, navigation: NavigationControls) {
  return <ProductTopNav v={v} navigation={navigation} />;
}

function ProductTopNav({ v, navigation }: { v: TopNavModel; navigation: NavigationControls }) {
  const openRoot = useOpenMaestroConversation();
  const narrow = useMediaQuery("(max-width: 768px)");
  const native = isDesktop();
  const section = v.settings?.section
    ? "Settings"
    : v.viewAutomations
      ? "Automations"
      : v.viewRoot
        ? "Maestro"
        : v.viewSessions
          ? "Sessions"
          : v.viewWorkflows
            ? "Workflows"
            : v.viewProjects
              ? "Projects"
              : v.viewFleet
                ? "Fleet"
                : v.viewCanvas
                  ? "Canvas"
                  : v.viewSources
                    ? "Sources"
                    : v.viewLibrary
                      ? "Library"
                      : v.viewInsights
                        ? "Insights"
                        : "Workspace";
  const sessionTitle = v.composing
    ? "New session"
    : v.bulkSelection
      ? "Selected sessions"
      : v.sel?.name || "Workspace";
  const actions = (
    <HStack gap={2}>
      <StatusCenterControl />
      <IconButton
        label="Go to Maestro"
        variant="ghost"
        size="sm"
        icon={<Icon icon={MessageSquare} size="sm" />}
        tooltip="Maestro · Ctrl+I"
        onClick={openRoot}
      />
      <IconButton
        label="Search and commands"
        tooltip="Search and commands"
        variant="ghost"
        size="sm"
        icon={<Icon icon={Search} size="sm" />}
        onClick={v.openPalette}
      />
      <IconButton
        label="Start a new session"
        tooltip="Start a new session"
        variant="ghost"
        size="sm"
        icon={<Icon icon={Plus} size="sm" />}
        onClick={v.newSession}
      />
    </HStack>
  );
  // TopNav participates in AppShell's mobile drawer context and renders its navigation.
  if (narrow)
    return (
      <TopNav label="Agent Canvas navigation" heading={<AgentCanvasLogo />} endContent={actions} />
    );
  return (
    // 48px unified title bar; the first 96px belong to the native macOS controls.
    <HStack
      as="nav"
      aria-label="Agent Canvas navigation"
      data-tauri-drag-region="deep"
      data-desktop-titlebar={native || undefined}
      gap={2}
      paddingInline={3}
      height="var(--spacing-12)"
      vAlign="center"
      style={{
        paddingInlineStart: native ? "calc(var(--spacing-12) * 2)" : undefined,
        background: "var(--color-background-body)",
        userSelect: "none",
      }}
    >
      <AgentCanvasLogo />
      <IconButton
        label={navigation.collapsed ? "Expand sidebar" : "Collapse sidebar"}
        tooltip={navigation.collapsed ? "Expand sidebar" : "Collapse sidebar"}
        aria-expanded={!navigation.collapsed}
        variant="ghost"
        size="sm"
        icon={<Icon icon={PanelLeft} size="sm" />}
        onClick={navigation.toggle}
      />
      {v.viewSessions && v.sessionSidepanelCollapsed && (
        <IconButton
          label="Expand session sidepanel"
          tooltip="Expand session sidepanel"
          variant="ghost"
          size="sm"
          icon={<Icon icon={PanelLeftOpen} size="sm" />}
          onClick={v.toggleSessionSidepanel}
        />
      )}
      <StackItem size="fill">
        <HStack gap={2} vAlign="center">
          <Text type="supporting" weight="semibold">
            {section}
          </Text>
          {v.viewSessions && (
            <>
              <Text type="supporting" color="disabled">
                /
              </Text>
              <TruncatedText type="supporting" color="secondary" maxLines={1}>
                {sessionTitle}
              </TruncatedText>
            </>
          )}
        </HStack>
      </StackItem>
      {actions}
    </HStack>
  );
}
