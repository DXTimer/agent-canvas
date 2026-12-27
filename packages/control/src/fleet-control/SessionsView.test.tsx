import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { createInitialFleetState } from "./initial-state";
import { renderSessionsView, sessionStatusVariant } from "./SessionsView";
import { renderProductTopNav } from "./ProductTopNav";

function renderView(
  collapsed: boolean,
  projectGroups: unknown[] = [],
  frequentRows: unknown[] = [],
) {
  return renderToStaticMarkup(
    renderSessionsView(
      {
        sessionSidepanelCollapsed: collapsed,
        toggleSessionSidepanel: () => undefined,
        sessionListCount: 0,
        sessionHostFilter: null,
        query: "",
        onQuery: () => undefined,
        sessionSearchLoading: false,
        sessionSearchError: "",
        newSession: () => undefined,
        sel: null,
        claimSessionListFocus: () => undefined,
        projectGroups,
        frequentRows,
        sessionsPageError: "",
        sessionHistoryHasMore: false,
        sessionsPageLoading: false,
        loadMoreSessions: () => undefined,
        composing: false,
        bulkSelection: null,
        showTerminal: false,
        bulkSessionNotice: null,
      },
      {
        renderCompose: () => null,
        renderTerminal: () => null,
      },
    ),
  );
}

test("the global workspace navigation replaces the expanded session sidepanel by default", () => {
  expect(createInitialFleetState("sessions").sessionSidepanelCollapsed).toBe(true);

  const markup = renderView(false);
  expect(markup).toContain('data-collapsed="false"');
  expect(markup).toContain('aria-label="Collapse session sidepanel"');
  expect(markup).toContain('id="sessions-listbox"');
});

test("a collapsed session sidepanel disappears and moves its expand control to the workspace header", () => {
  const sidepanelMarkup = renderView(true);
  expect(sidepanelMarkup).toContain('data-collapsed="true"');
  expect(sidepanelMarkup).not.toContain('aria-label="Session sidepanel"');
  expect(sidepanelMarkup).not.toContain('aria-label="Expand session sidepanel"');
  const headerMarkup = renderToStaticMarkup(
    renderProductTopNav(
      {
        viewRoot: false,
        viewSessions: true,
        viewWorkflows: false,
        viewProjects: false,
        viewFleet: false,
        viewCanvas: false,
        viewSources: false,
        viewLibrary: false,
        composing: false,
        bulkSelection: null,
        sessionSidepanelCollapsed: true,
        toggleSessionSidepanel: () => undefined,
        openPalette: () => undefined,
        newSession: () => undefined,
      },
      { collapsed: false, toggle: () => undefined },
    ),
  );
  expect(headerMarkup).toContain('aria-label="Expand session sidepanel"');
  expect(headerMarkup).toContain("Sessions");
});

test("needs-input and ready-for-review sessions have distinct status colors", () => {
  expect(sessionStatusVariant("input")).toBe("warning");
  expect(sessionStatusVariant("review")).toBe("success");
});

test("in-progress sessions are visually distinct from idle and down sessions", () => {
  expect(sessionStatusVariant("progress")).toBe("accent");
  expect(sessionStatusVariant("idle")).toBe("neutral");
  expect(sessionStatusVariant("down")).toBe("error");
});

test("done does not share ready-for-review's color", () => {
  expect(sessionStatusVariant("done")).not.toBe(sessionStatusVariant("review"));
  expect(sessionStatusVariant("done")).toBe("neutral");
});

test("shows an active relocation directly on the same session row", () => {
  const markup = renderView(false, [
    {
      label: "Agent Canvas",
      count: 1,
      statuses: [
        {
          key: "progress",
          status: "progress",
          label: "IN PROGRESS",
          count: 1,
          hiddenCount: 0,
          expanded: false,
          onToggle: () => undefined,
          rows: [
            {
              id: "session-1",
              optionId: "session-option-session-1",
              selected: true,
              onSelect: () => undefined,
              name: "Relocating work",
              desc: "Continue the task",
              host: "MacBook",
              project: "Agent Canvas",
              branch: "codex/relocation",
              tool: "Claude Code",
              time: "now",
              relocation: {
                label: "Moving",
                routeLabel: "MacBook → Mac Mini",
                phaseLabel: "transferring",
              },
            },
          ],
        },
      ],
    },
  ]);

  expect(markup).toContain("Moving");
  expect(markup).toContain("MacBook → Mac Mini · transferring");
  expect(markup).toContain('data-session-id="session-1"');
});

function denseRowMarkup(projectOverrides: Record<string, unknown> = {}) {
  return renderView(false, [
    {
      label: "Agent Canvas",
      count: 1,
      pinned: false,
      onTogglePin: () => undefined,
      ...projectOverrides,
      statuses: [
        {
          key: "progress",
          status: "progress",
          label: "IN PROGRESS",
          count: 1,
          hiddenCount: 0,
          expanded: false,
          onToggle: () => undefined,
          rows: [
            {
              id: "session-1",
              optionId: "session-option-session-1",
              selected: true,
              onSelect: () => undefined,
              name: "Relocating work",
              desc: "Continue the task",
              host: "MacBook",
              project: "Agent Canvas",
              branch: "codex/relocation",
              tool: "Claude Code",
              time: "now",
              relocation: null,
            },
          ],
        },
      ],
    },
  ]);
}

test("session rows keep full names for fade overflow and normal-weight selection", () => {
  const markup = denseRowMarkup();

  expect(markup).toContain("session-row-name");
  expect(markup).toContain("session-row-name-copy");
  expect(markup).toContain("background-color:var(--color-overlay-hover)");
  // The name remains available to assistive technology and as a motion-free fallback.
  expect(markup).toContain('title="Relocating work · In progress"');
});

test("a session row preserves the name and reserves its trailing area for activity", () => {
  const markup = denseRowMarkup();

  expect(markup).toContain("Relocating work");
  expect(markup).toContain("session-activity-signals");
  expect(markup).not.toContain(">now<");

  // The first prompt, host, project/branch and tool are all gone from the row —
  // they live in the session detail instead.
  expect(markup).not.toContain("Continue the task");
  expect(markup).not.toContain("MacBook");
  expect(markup).not.toContain("codex/relocation");
});

test("project headers expose a direct new-session action", () => {
  const markup = denseRowMarkup({ onNewSession: () => undefined });

  expect(markup).toContain('aria-label="New session for Agent Canvas"');
  expect(markup).not.toContain('aria-label="New session for Agent Canvas" disabled=""');
});

test("historical project headers keep the shortcut visible but disabled", () => {
  const markup = denseRowMarkup({ onNewSession: undefined });

  expect(markup).toContain('aria-label="New session for Agent Canvas"');
  expect(markup).toContain("Agent Canvas is unavailable for new sessions");
  expect(markup).toMatch(/aria-label="New session for Agent Canvas"[^>]*aria-disabled="true"/);
});

test("the trailing review signal follows status, not substrings of the project name", () => {
  // "shutdown" contains "down"; the old substring matcher turned every row in
  // this project red.
  const markup = renderView(false, [
    {
      label: "shutdown-tooling",
      count: 1,
      pinned: false,
      onTogglePin: () => undefined,
      statuses: [
        {
          key: "shutdown-tooling\u0000review",
          status: "review",
          label: "READY FOR REVIEW",
          count: 1,
          hiddenCount: 0,
          expanded: false,
          onToggle: () => undefined,
          rows: [
            {
              id: "session-1",
              optionId: "session-option-session-1",
              selected: false,
              onSelect: () => undefined,
              name: "Review me",
              time: "3d",
              relocation: null,
            },
          ],
        },
      ],
    },
  ]);

  expect(markup).toContain('aria-label="Ready for review"');
  expect(markup).toContain('data-color="success"');
  expect(markup).not.toContain('aria-label="Offline"');
});

test("each project header exposes a pin toggle reflecting its pinned state", () => {
  const unpinned = denseRowMarkup();
  expect(unpinned).toContain('aria-label="Pin Agent Canvas to the top"');
  expect(unpinned).toContain('aria-pressed="false"');

  const pinned = denseRowMarkup({ pinned: true });
  expect(pinned).toContain('aria-label="Unpin Agent Canvas from the top"');
  expect(pinned).toContain('aria-pressed="true"');
});

test("Frequent rows form a flat section with contextual labels and no false empty state", () => {
  const markup = renderView(
    false,
    [],
    [
      {
        id: "frequent",
        optionId: "session-option-frequent",
        name: "Current work",
        project: "Alpha",
        host: "MacBook",
        status: "input",
        time: "now",
        onSelect() {},
      },
    ],
  );
  expect(markup).toContain('aria-label="Frequent sessions"');
  expect(markup).toContain('title="Current work · Alpha · MacBook · Needs input"');
  expect(markup).toContain(">Needs input<");
  expect(markup.match(/id="session-option-frequent"/g)).toHaveLength(1);
  expect(markup).not.toContain("No matching sessions");
  expect(markup).not.toContain('aria-label="Alpha sessions"');
});
