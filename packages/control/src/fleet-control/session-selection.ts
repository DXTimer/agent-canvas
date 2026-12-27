import type { Session, Status } from "./types";
import type { SessionRelocationOperation } from "@agent-canvas/shared";
import { isFrequentSessionEligible } from "./frequent-sessions";
import {
  isSessionRelocationActive,
  latestSessionRelocationOperation,
} from "./session-relocation-model";

export const SESSION_STATUS_ORDER: Status[] = [
  "input",
  "review",
  "progress",
  "idle",
  "stopped",
  "done",
  "down",
  "unknown",
];
export const DEFAULT_SESSIONS_PER_STATUS = 5;

// Reaching `done` costs many deliberate steps, so the operator already knows
// what landed there. The section stays (for recall), collapsed to the newest
// entry, with "Show more" behind the same toggle every other status uses.
export const SESSIONS_PER_STATUS_OVERRIDES: Partial<Record<Status, number>> = {
  done: 1,
};

export function sessionsPerStatus(status: Status) {
  return SESSIONS_PER_STATUS_OVERRIDES[status] ?? DEFAULT_SESSIONS_PER_STATUS;
}

// Pinned projects float to the top; within each tier the order stays
// alphabetical so the list never reshuffles under the operator.
function projectRank(project: string, pinnedProjects?: ReadonlySet<string>) {
  return pinnedProjects?.has(project) ? 0 : 1;
}

// `done` is the one status collapsed to a single row, so that row has to be the
// newest one — every other status keeps the stable alphabetical order.
function compareWithinStatus(left: Session, right: Session) {
  if (left.status === "done" && right.status === "done") {
    const leftAt = Date.parse(left.activityAt ?? "");
    const rightAt = Date.parse(right.activityAt ?? "");
    if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt) {
      return rightAt - leftAt;
    }
  }
  return left.name.localeCompare(right.name);
}

export type GroupedSessionList = {
  project: string;
  pinned: boolean;
  count: number;
  statuses: Array<{
    key: string;
    status: Status;
    count: number;
    hiddenCount: number;
    expanded: boolean;
    sessions: Session[];
  }>;
};

export function sessionStatusGroupKey(project: string, status: Status) {
  return `${project}\u0000${status}`;
}

export function groupVisibleSessions({
  sessions,
  query,
  hostId,
  expandedGroups = {},
  selectedId,
  contentMatchIds,
  pinnedProjects,
}: {
  sessions: Session[];
  query: string;
  hostId?: string;
  expandedGroups?: Record<string, boolean>;
  selectedId?: string;
  contentMatchIds?: ReadonlySet<string>;
  pinnedProjects?: ReadonlySet<string>;
}): GroupedSessionList[] {
  const normalizedQuery = query.toLowerCase();
  const filtered = sessions
    .filter(
      (session) =>
        (!hostId || session.hostId === hostId) &&
        (!normalizedQuery ||
          contentMatchIds?.has(session.id) ||
          (session.name + session.desc + session.host + session.project)
            .toLowerCase()
            .includes(normalizedQuery)),
    )
    .slice()
    .sort(
      (left, right) =>
        projectRank(left.project, pinnedProjects) - projectRank(right.project, pinnedProjects) ||
        left.project.localeCompare(right.project) ||
        SESSION_STATUS_ORDER.indexOf(left.status) - SESSION_STATUS_ORDER.indexOf(right.status) ||
        compareWithinStatus(left, right),
    );

  const projects = new Map<string, Map<Status, Session[]>>();
  for (const session of filtered) {
    const statuses = projects.get(session.project) ?? new Map<Status, Session[]>();
    const statusSessions = statuses.get(session.status) ?? [];
    statusSessions.push(session);
    statuses.set(session.status, statusSessions);
    projects.set(session.project, statuses);
  }

  return [...projects.entries()].map(([project, statuses]) => ({
    project,
    pinned: Boolean(pinnedProjects?.has(project)),
    count: [...statuses.values()].reduce((count, rows) => count + rows.length, 0),
    statuses: SESSION_STATUS_ORDER.flatMap((status) => {
      const allSessions = statuses.get(status) ?? [];
      if (!allSessions.length) return [];
      const key = sessionStatusGroupKey(project, status);
      const limit = sessionsPerStatus(status);
      const expanded = Boolean(expandedGroups[key]);
      let visibleSessions = expanded ? allSessions : allSessions.slice(0, limit);
      const selected = allSessions.find((session) => session.id === selectedId);
      if (!expanded && selected && !visibleSessions.includes(selected)) {
        visibleSessions = [...allSessions.slice(0, limit - 1), selected];
      }
      return [
        {
          key,
          status,
          count: allSessions.length,
          hiddenCount: expanded ? 0 : allSessions.length - visibleSessions.length,
          expanded,
          sessions: visibleSessions,
        },
      ];
    }),
  }));
}

export function orderedVisibleSessionIds({
  sessions,
  query,
  hostId,
  expandedGroups,
  selectedId,
  contentMatchIds,
  pinnedProjects,
  frequentSessionIds,
  sessionRelocations,
}: {
  sessions: Session[];
  query: string;
  hostId?: string;
  expandedGroups?: Record<string, boolean>;
  selectedId?: string;
  contentMatchIds?: ReadonlySet<string>;
  pinnedProjects?: ReadonlySet<string>;
  frequentSessionIds?: readonly string[];
  sessionRelocations?: readonly SessionRelocationOperation[];
}) {
  const projection = buildSessionListProjection({
    sessions,
    query,
    hostId,
    expandedGroups,
    selectedId,
    contentMatchIds,
    pinnedProjects,
    frequentSessionIds,
    sessionRelocations,
  });
  return [
    ...projection.frequentSessions.map((session) => session.id),
    ...projection.projectGroups.flatMap((project) =>
      project.statuses.flatMap((statusGroup) => statusGroup.sessions.map((session) => session.id)),
    ),
  ];
}

export function buildSessionListProjection(
  options: Parameters<typeof groupVisibleSessions>[0] & {
    frequentSessionIds?: readonly string[];
    sessionRelocations?: readonly SessionRelocationOperation[];
  },
) {
  const sessionsForSelectedHost = options.sessions.filter((session) => {
    if (!options.hostId || session.hostId === options.hostId) return true;
    const operation = latestSessionRelocationOperation(
      options.sessionRelocations ?? [],
      session.id,
    );
    return (
      isSessionRelocationActive(operation) &&
      (operation?.sourceHostId === options.hostId || operation?.targetHostId === options.hostId)
    );
  });
  const query = options.query.toLowerCase();
  const matches = sessionsForSelectedHost.filter(
    (session) =>
      !query ||
      options.contentMatchIds?.has(session.id) ||
      (session.name + session.desc + session.host + session.project).toLowerCase().includes(query),
  );
  const byId = new Map(matches.map((session) => [session.id, session]));
  const frequentSessions = [...new Set(options.frequentSessionIds ?? [])]
    .slice(0, 6)
    .flatMap((id) => {
      const session = byId.get(id);
      return session && isFrequentSessionEligible(session) ? [session] : [];
    });
  const frequentIds = new Set(frequentSessions.map((session) => session.id));
  const projectGroups = groupVisibleSessions({
    ...options,
    hostId: undefined,
    sessions: matches.filter((session) => !frequentIds.has(session.id)),
  });
  return { sessionsForSelectedHost, frequentSessions, projectGroups };
}

export function selectionAfterSessionClick({
  orderedIds,
  selectedId,
  selectedIds,
  anchorId,
  clickedId,
  shiftKey,
}: {
  orderedIds: string[];
  selectedId: string;
  selectedIds: string[];
  anchorId: string;
  clickedId: string;
  shiftKey: boolean;
}) {
  if (!shiftKey || !orderedIds.includes(clickedId)) {
    return { selectedId: clickedId, selectedIds: [clickedId], anchorId: clickedId };
  }

  const resolvedAnchor = orderedIds.includes(anchorId)
    ? anchorId
    : orderedIds.includes(selectedId)
      ? selectedId
      : clickedId;
  const anchorIndex = orderedIds.indexOf(resolvedAnchor);
  const clickedIndex = orderedIds.indexOf(clickedId);
  const range = orderedIds.slice(
    Math.min(anchorIndex, clickedIndex),
    Math.max(anchorIndex, clickedIndex) + 1,
  );

  // Keep the anchor stable so subsequent Shift-clicks can grow or shrink the
  // same contiguous selection in either direction.
  return {
    selectedId: clickedId,
    selectedIds: range.length ? range : selectedIds,
    anchorId: resolvedAnchor,
  };
}
