import type { Session, Status } from "./types";
import type { HostRecord, SessionRelocationOperation } from "@agent-canvas/shared";
import { buildSessionListProjection } from "./session-selection";
import {
  isSessionRelocationActive,
  latestSessionRelocationOperation,
} from "./session-relocation-model";

type StatusMeta = Record<Status, { glyph: string; color: string }>;

type SessionSegmentsOptions = {
  sessions: Session[];
  query: string;
  selectedSessionHostId?: string;
  hosts?: HostRecord[];
  sessionRelocations?: SessionRelocationOperation[];
  selectedId: string;
  contentMatchIds?: ReadonlySet<string>;
  selectedIds: string[];
  expandedGroups: Record<string, boolean>;
  pinnedProjects?: ReadonlySet<string>;
  frequentSessionIds?: readonly string[];
  detailMode: string;
  colors: Record<string, string>;
  statusMeta: StatusMeta;
  toolColor: Record<string, string>;
  glyphStyleFor: (meta: StatusMeta[Status], size: number) => string;
  selectSession: (sessionId: string, shiftKey: boolean) => void;
  toggleGroup: (groupKey: string) => void;
  togglePin: (project: string) => void;
};

export function buildSessionSegments({
  sessions,
  query,
  selectedSessionHostId,
  hosts = [],
  sessionRelocations = [],
  selectedId,
  contentMatchIds,
  selectedIds,
  expandedGroups,
  pinnedProjects,
  frequentSessionIds,
  detailMode,
  colors: C,
  statusMeta,
  toolColor,
  glyphStyleFor,
  selectSession,
  toggleGroup,
  togglePin,
}: SessionSegmentsOptions) {
  const {
    sessionsForSelectedHost,
    frequentSessions,
    projectGroups: groups,
  } = buildSessionListProjection({
    sessions,
    query,
    hostId: selectedSessionHostId,
    expandedGroups,
    selectedId,
    contentMatchIds,
    pinnedProjects,
    frequentSessionIds,
    sessionRelocations,
  });
  const hostNames = new Map(hosts.map((host) => [host.id, host.name]));
  const mkRow = (s: Session) => {
    const meta = statusMeta[s.status];
    const relocation = latestSessionRelocationOperation(sessionRelocations, s.id);
    const relocationActive = isSessionRelocationActive(relocation);
    const sourceHost = relocation
      ? (hostNames.get(relocation.sourceHostId) ?? relocation.sourceHostId)
      : "";
    const targetHost = relocation
      ? (hostNames.get(relocation.targetHostId) ?? relocation.targetHostId)
      : "";
    const focused = s.id === selectedId && detailMode === "session";
    const selected = selectedIds.includes(s.id) && detailMode === "session";
    return {
      id: s.id,
      status: s.status,
      activity: s.activity,
      name: s.name,
      forked: s.forked,
      desc: s.desc,
      time: s.time,
      host: s.host,
      project: s.project,
      branch: s.branch,
      tool: s.tool,
      relocation: relocationActive
        ? {
            label: "Moving",
            routeLabel: `${sourceHost} → ${targetHost}`,
            phaseLabel: relocation?.phase.replaceAll("_", " ") ?? "moving",
          }
        : null,
      toolColor: toolColor[s.tool] || "#9b9ba6",
      glyph: meta.glyph,
      glyphStyle: glyphStyleFor(meta, 12),
      selected,
      focused,
      optionId: `session-option-${s.id}`,
      bar: focused ? meta.color : "transparent",
      wrap: `display:block; width:100%; padding:9px 13px 10px 12px; cursor:pointer; user-select:none; border:0; border-left:2px solid ${focused ? meta.color : selected ? "#4b5568" : "transparent"}; background:${selected ? "#17171c" : "transparent"}; text-align:left;`,
      onSelect: (event: { shiftKey: boolean }) => selectSession(s.id, event.shiftKey),
    };
  };
  const statusPresentation: Record<Status, { label: string; color: string; glow: string }> = {
    input: { label: "NEEDS INPUT", color: C.amber, glow: "rgba(227,160,8,.5)" },
    review: { label: "READY FOR REVIEW", color: C.green, glow: "rgba(63,185,80,.5)" },
    progress: { label: "IN PROGRESS", color: C.blue, glow: "rgba(68,147,248,.5)" },
    idle: { label: "LIVE · IDLE", color: "#7aa7e0", glow: "rgba(122,167,224,.4)" },
    stopped: {
      label: "STOPPED",
      color: C.gray,
      glow: "color-mix(in srgb, var(--color-neutral) 40%, transparent)",
    },
    // Deliberately NOT green: sharing "review"'s color made a finished session
    // read as one still asking to be looked at. Done is inert, so it reads
    // neutral like the other terminal states.
    done: {
      label: "DONE",
      color: C.gray,
      glow: "color-mix(in srgb, var(--color-neutral) 40%, transparent)",
    },
    down: { label: "DOWN", color: C.red, glow: "rgba(248,81,73,.4)" },
    unknown: { label: "UNKNOWN", color: C.gray, glow: "rgba(139,139,149,.4)" },
  };
  const projectGroups = groups.map((project) => ({
    label: project.project,
    count: project.count,
    pinned: project.pinned,
    onTogglePin: () => togglePin(project.project),
    statuses: project.statuses.map((group) => ({
      ...statusPresentation[group.status],
      key: group.key,
      status: group.status,
      count: group.count,
      hiddenCount: group.hiddenCount,
      expanded: group.expanded,
      rows: group.sessions.map(mkRow),
      onToggle: () => toggleGroup(group.key),
    })),
  }));

  return { sessionsForSelectedHost, projectGroups, frequentRows: frequentSessions.map(mkRow) };
}
