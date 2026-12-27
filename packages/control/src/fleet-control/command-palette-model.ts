import type { AttentionItemRecord } from "@agent-canvas/shared";
import type { Machine, Project, Session, State, Status } from "./types";

type StatusMeta = Record<Status, { glyph: string; color: string }>;

type PaletteCommand = {
  label: string;
  desc: string;
  cat: string;
  glyph: string;
  gc: string;
  run: () => void;
};

type CommandPaletteModelOptions = {
  state: State;
  projects: Project[];
  sessions: Session[];
  machines: Machine[];
  attention: AttentionItemRecord[];
  colors: Record<string, string>;
  statusMeta: StatusMeta;
  monoFont: string;
  setView: (view: State["view"]) => void;
  newSession: () => void;
  openAddProject: () => void;
  openRegisterMachine: () => void;
  selectProject: (projectId: string) => void;
  selectSession: (sessionId: string) => void;
  openSessionsForHost: (hostId: string) => void;
};

export function buildCommandPaletteModel({
  state,
  projects,
  sessions,
  machines,
  attention,
  colors: C,
  statusMeta,
  monoFont,
  setView,
  newSession,
  openAddProject,
  openRegisterMachine,
  selectProject,
  selectSession,
  openSessionsForHost,
}: CommandPaletteModelOptions) {
  const pq = state.paletteQ.toLowerCase();
  const cmds: PaletteCommand[] = [
    {
      label: "Sessions",
      desc: "go to sessions",
      cat: "view",
      glyph: "▤",
      gc: "#9b9ba6",
      run: () => setView("sessions"),
    },
    {
      label: "Projects",
      desc: "go to projects",
      cat: "view",
      glyph: "▥",
      gc: "#9b9ba6",
      run: () => setView("projects"),
    },
    {
      label: "Workflows",
      desc: "workflow definitions, runs, and PR readiness",
      cat: "view",
      glyph: "▧",
      gc: "#9b9ba6",
      run: () => setView("workflows"),
    },
    {
      label: "Automations",
      desc: "scheduled fresh jobs and conversation heartbeats",
      cat: "view",
      glyph: "◷",
      gc: "var(--color-text-secondary)",
      run: () => setView("automations"),
    },
    {
      label: "Fleet",
      desc: "go to fleet",
      cat: "view",
      glyph: "▦",
      gc: "#9b9ba6",
      run: () => setView("fleet"),
    },
    {
      label: "Canvas",
      desc: "go to canvas",
      cat: "view",
      glyph: "◇",
      gc: "#9b9ba6",
      run: () => setView("canvas"),
    },
    {
      label: "Library",
      desc: "go to skills & MCP",
      cat: "view",
      glyph: "▮",
      gc: "#9b9ba6",
      run: () => setView("library"),
    },
    {
      label: "Sources",
      desc: "go to data and integration setup",
      cat: "view",
      glyph: "◫",
      gc: "#9b9ba6",
      run: () => setView("sources"),
    },
    {
      label: "New session",
      desc: "start an agent",
      cat: "action",
      glyph: "+",
      gc: "#3fb950",
      run: newSession,
    },
    {
      label: "Add project",
      desc: "a location on disk",
      cat: "action",
      glyph: "+",
      gc: "#a371f7",
      run: openAddProject,
    },
    {
      label: "Register machine",
      desc: "add to fleet",
      cat: "action",
      glyph: "+",
      gc: "#4493f8",
      run: openRegisterMachine,
    },
  ];
  const projCmds: PaletteCommand[] = projects.map((p) => ({
    label: p.name,
    desc: p.deps.length + " machines",
    cat: "project",
    glyph: "▥",
    gc: "#8a8a93",
    run: () => selectProject(p.id),
  }));
  const sessCmds: PaletteCommand[] = sessions.map((s) => {
    const m = statusMeta[s.status];
    return {
      label: s.name,
      desc: s.host,
      cat: "session",
      glyph: m.glyph,
      gc: m.color,
      run: () => selectSession(s.id),
    };
  });
  const machineCmds: PaletteCommand[] = machines.map((m) => ({
    label: m.name,
    desc: `${m.status} · ${m.addr}`,
    cat: "machine",
    glyph: "◉",
    gc:
      m.status === "offline"
        ? C.red
        : m.status === "flaky"
          ? C.amber
          : m.status === "new"
            ? C.gray
            : C.green,
    run: () => openSessionsForHost(m.id),
  }));
  const attentionCmds: PaletteCommand[] = attention
    .filter((item) => item.state === "open")
    .map((item) => {
      const session = sessions.find((candidate) => candidate.id === item.sessionId);
      return {
        label: item.title,
        desc: session ? `${session.name} · ${session.host}` : item.hostId,
        cat: "attention",
        glyph: item.type === "approval_needed" ? "!" : "?",
        gc: item.severity === "critical" || item.severity === "high" ? C.red : C.amber,
        run: () => {
          if (item.sessionId) selectSession(item.sessionId);
          else setView("sources");
        },
      };
    });
  const filteredPaletteItems = cmds
    .concat(projCmds)
    .concat(sessCmds)
    .concat(machineCmds)
    .concat(attentionCmds)
    .filter((p) => !pq || p.label.toLowerCase().includes(pq) || p.desc.toLowerCase().includes(pq));
  const selectedPaletteIndex = Math.min(
    state.paletteIndex,
    Math.max(0, filteredPaletteItems.length - 1),
  );
  return filteredPaletteItems.map((p, i) => ({
    label: p.label,
    desc: p.desc,
    cat: p.cat,
    glyph: p.glyph,
    run: p.run,
    bg: i === selectedPaletteIndex ? "#1c1c22" : "transparent",
    glyphStyle: `font-family:${monoFont}; font-size:12px; width:16px; text-align:center; color:${p.gc};`,
  }));
}
