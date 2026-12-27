import type { Project, Session, State, Status } from "./types";

export function buildFleetShellModel({
  state,
  sessions,
  projects,
  liveCount,
  nodeCount,
  linkCount,
  skillCount,
  mcpCount,
  setView,
  openSettings,
}: {
  state: State;
  sessions: Session[];
  projects: Project[];
  liveCount: number;
  nodeCount: number;
  linkCount: number;
  skillCount: number;
  mcpCount: number;
  setView: (view: State["view"]) => void;
  openSettings: () => void;
}) {
  const counts: Record<Status, number> = {
    input: 0,
    review: 0,
    progress: 0,
    idle: 0,
    stopped: 0,
    done: 0,
    down: 0,
    unknown: 0,
  };
  sessions.forEach((session) => counts[session.status]++);
  // Settings is a page: while it shows, no workspace view is the current one.
  const settingsOpen = state.settingsSection !== null;

  const navItem = (view: State["view"]) => ({
    bg: state.view === view ? "#15151a" : "transparent",
    bar: state.view === view ? "#3fb950" : "transparent",
    fg: state.view === view ? "#ECECEF" : "#6f6f78",
  });
  const sessionsNav = navItem("sessions");
  const workflowsNav = navItem("workflows");
  const projectsNav = navItem("projects");
  const fleetNav = navItem("fleet");
  const canvasNav = navItem("canvas");
  const sourcesNav = navItem("sources");
  const libraryNav = navItem("library");
  const insightsNav = navItem("insights");

  return {
    summary: {
      review: counts.review,
      input: counts.input,
      working: counts.progress,
      total: sessions.length,
    },
    statusbar: {
      live: liveCount,
      total: sessions.length,
      context:
        state.view === "canvas"
          ? "canvas · " + nodeCount + " nodes · " + linkCount + " links"
          : state.view === "sources"
            ? "external sources · immutable context"
            : state.view === "fleet"
              ? "fleet"
              : state.view === "library"
                ? "library · " + skillCount + " skills · " + mcpCount + " mcp"
                : state.view === "insights"
                  ? "insights"
                  : state.view === "projects"
                    ? "projects · " + projects.length
                    : state.view === "workflows"
                      ? "workflows · definitions and durable run history"
                      : "sessions · " + state.selectedId,
    },
    nav: {
      sBg: sessionsNav.bg,
      sBar: sessionsNav.bar,
      sFg: sessionsNav.fg,
      wfBg: workflowsNav.bg,
      wfBar: workflowsNav.bar,
      wfFg: workflowsNav.fg,
      pBg: projectsNav.bg,
      pBar: projectsNav.bar,
      pFg: projectsNav.fg,
      fBg: fleetNav.bg,
      fBar: fleetNav.bar,
      fFg: fleetNav.fg,
      cBg: canvasNav.bg,
      cBar: canvasNav.bar,
      cFg: canvasNav.fg,
      dBg: sourcesNav.bg,
      dBar: sourcesNav.bar,
      dFg: sourcesNav.fg,
      lBg: libraryNav.bg,
      lBar: libraryNav.bar,
      lFg: libraryNav.fg,
      iBg: insightsNav.bg,
      iBar: insightsNav.bar,
      iFg: insightsNav.fg,
    },
    go: {
      root: () => setView("root"),
      sessions: () => setView("sessions"),
      workflows: () => setView("workflows"),
      automations: () => setView("automations"),
      projects: () => setView("projects"),
      fleet: () => setView("fleet"),
      canvas: () => setView("canvas"),
      sources: () => setView("sources"),
      library: () => setView("library"),
      insights: () => setView("insights"),
      settings: openSettings,
    },
    viewRoot: !settingsOpen && state.view === "root",
    viewSessions: !settingsOpen && state.view === "sessions",
    viewWorkflows: !settingsOpen && state.view === "workflows",
    viewAutomations: !settingsOpen && state.view === "automations",
    viewProjects: !settingsOpen && state.view === "projects",
    viewFleet: !settingsOpen && state.view === "fleet",
    viewCanvas: !settingsOpen && state.view === "canvas",
    viewSources: !settingsOpen && state.view === "sources",
    viewLibrary: !settingsOpen && state.view === "library",
    viewInsights: !settingsOpen && state.view === "insights",
    projectCount: projects.length,
  };
}
