import { useState } from "react";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import {
  BarChart3,
  AlarmClock,
  Database,
  Folder,
  Layers,
  LibraryBig,
  MessageSquare,
  Network,
  Plus,
  Server,
  Settings,
  Workflow,
} from "lucide-react";
import {
  SideNav,
  SideNavItem,
  SideNavSection,
  type SideNavProps,
} from "@astryxdesign/core/SideNav";
import { Badge } from "@astryxdesign/core/Badge";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import type { FleetControlRenderModel } from "./fleet-control-render-model";
import { useHostHumanActions } from "./HostHumanActions";

export function readNavigationCollapsed() {
  try {
    return localStorage.getItem("agent-canvas.navigationCollapsed") === "true";
  } catch {
    return false;
  }
}

export function WorkspaceSideNav({
  v,
  onNavigate,
  collapsed,
  onCollapsedChange,
  handleRef,
}: {
  v: FleetControlRenderModel;
  onNavigate(): void;
  collapsed: boolean;
  onCollapsedChange(value: boolean): void;
  handleRef: SideNavProps["handleRef"];
}) {
  const {
    snapshot: actions,
    label: statusLabel,
    disabled: actionsUnavailable,
  } = useHostHumanActions();
  const mobile = useMediaQuery("(max-width: 768px)");
  const compact = collapsed && !mobile;
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("agent-canvas.projectNavigation") ?? "{}");
      return saved && typeof saved === "object" ? saved : {};
    } catch {
      return {};
    }
  });
  const navigate = (action: () => void) => (event: React.MouseEvent) => {
    event.preventDefault();
    // Settings is a page in the workspace, so going anywhere else leaves it.
    if (action !== v.go.settings) v.settings.close();
    action();
    onNavigate();
  };
  const attention = v.summary.input + v.summary.review;
  const destinations = [
    ["automations", "Automations", AlarmClock, v.viewAutomations],
    ["workflows", "Workflows", Workflow, v.viewWorkflows],
    ["canvas", "Canvas", Layers, v.viewCanvas],
    ["fleet", "Fleet", Server, v.viewFleet],
  ] as const;
  return (
    <SideNav
      handleRef={handleRef}
      resizable={{
        defaultWidth: 280,
        minWidth: 220,
        maxWidth: 380,
        autoSaveId: "agent-canvas-navigation",
      }}
      collapsible={{
        isCollapsed: compact,
        hasButton: false,
        onCollapsedChange,
      }}
      footer={
        <VStack gap={2}>
          <HStack gap={2} padding={2} vAlign="center" hAlign={compact ? "center" : "start"}>
            <StatusDot
              variant={
                actionsUnavailable || actions?.count
                  ? "warning"
                  : v.summary.working
                    ? "accent"
                    : "success"
              }
              label={statusLabel}
              isPulsing={Boolean(v.summary.working)}
            />
            {!compact && (
              <Text type="supporting" color="secondary">
                {statusLabel}
              </Text>
            )}
          </HStack>
          <SideNavItem
            label="Settings"
            icon={Settings}
            isSelected={v.settings.section !== null}
            onClick={navigate(v.go.settings)}
          />
          <HStack gap={2} padding={2} vAlign="center" hAlign={compact ? "center" : "start"}>
            <StatusDot
              variant={v.daemonPill.status === "live" ? "success" : "neutral"}
              label={v.daemonPill.label}
            />
            {!compact && (
              <Text type="supporting" color="secondary">
                {v.daemonPill.label}
              </Text>
            )}
          </HStack>
        </VStack>
      }
    >
      <SideNavSection title="Workspace" isHeaderHidden>
        <SideNavItem
          label="Maestro"
          href="?view=root"
          icon={Network}
          isSelected={v.viewRoot}
          onClick={navigate(v.go.root)}
        />
        <SideNavItem
          label="All sessions"
          href="?view=sessions"
          icon={MessageSquare}
          isSelected={v.viewSessions}
          endContent={attention ? <Badge label={String(attention)} /> : undefined}
          onClick={navigate(v.workspaceNavigation.openAllSessions)}
        />
        {destinations.map(([key, label, icon, selected]) => (
          <SideNavItem
            key={key}
            label={label}
            icon={icon}
            href={`?view=${key}`}
            isSelected={selected}
            onClick={navigate(v.go[key])}
          />
        ))}
      </SideNavSection>
      <SideNavSection title="Projects">
        <SideNavItem
          label="All projects"
          icon={Folder}
          href="?view=projects"
          isSelected={
            v.viewProjects ||
            (compact && v.workspaceNavigation.projects.some((project) => project.selected))
          }
          onClick={navigate(v.go.projects)}
        />
        {!compact &&
          v.workspaceNavigation.projects.map((project) => (
            <SideNavItem
              key={project.id}
              label={project.name}
              icon={Folder}
              collapsible={{
                isCollapsed: collapsedProjects[project.id] === true,
                onCollapsedChange: (value) => {
                  const next = { ...collapsedProjects, [project.id]: value };
                  setCollapsedProjects(next);
                  try {
                    localStorage.setItem("agent-canvas.projectNavigation", JSON.stringify(next));
                  } catch {
                    /* Storage may be unavailable. */
                  }
                },
              }}
              onClick={navigate(project.open)}
            >
              <SideNavItem
                label="Overview"
                isSelected={project.selected}
                onClick={navigate(project.open)}
              />
              <SideNavItem label="New session" icon={Plus} onClick={navigate(project.create)} />
              {project.sessions.map((session) => (
                <SideNavItem
                  key={session.id}
                  label={session.name}
                  isSelected={v.viewSessions && session.id === v.sel?.id}
                  endContent={
                    <StatusDot
                      label={session.status}
                      variant={
                        session.status === "input" || session.status === "review"
                          ? "warning"
                          : session.status === "progress"
                            ? "accent"
                            : "neutral"
                      }
                    />
                  }
                  onClick={navigate(session.open)}
                />
              ))}
            </SideNavItem>
          ))}
      </SideNavSection>
      <SideNavSection title="Resources">
        <SideNavItem
          label="Sources"
          icon={Database}
          href="?view=sources"
          isSelected={v.viewSources}
          onClick={navigate(v.go.sources)}
        />
        <SideNavItem
          label="Library"
          icon={LibraryBig}
          href="?view=library"
          isSelected={v.viewLibrary}
          onClick={navigate(v.go.library)}
        />
        <SideNavItem
          label="Insights"
          icon={BarChart3}
          href="?view=insights"
          isSelected={v.viewInsights}
          onClick={navigate(v.go.insights)}
        />
      </SideNavSection>
    </SideNav>
  );
}
