import { expect, test } from "bun:test";
import { projectDeploymentSetupKey } from "./add-project-actions";
import { buildProjectOverviewModel } from "./project-overview-model";
import { projectOverviewState } from "./project-overview-state";
import type { Machine, Project, State, Status } from "./types";

const project: Project = {
  id: "project-1",
  name: "Agent Canvas",
  repo: "local",
  branch: "main",
  deps: [],
};

const machine: Machine = {
  id: "machine-1",
  name: "Mac Mini",
  addr: "127.0.0.1",
  os: "macOS",
  local: false,
  status: "live",
  tools: [],
  allowedTools: [],
  approvedRoots: [],
  terminalPermission: true,
  readOnly: false,
  sessions: 0,
  load: 0,
  lastSeen: "now",
};

const setupKey = projectDeploymentSetupKey(project.id, machine.id);

test("a pending machine setup is visibly acknowledged and cannot be triggered again", () => {
  let setupCalls = 0;
  const result = buildProjectOverviewModel({
    state: {
      selectedProject: project.id,
      projectSetupBusy: { [setupKey]: true },
    } as State,
    projects: [project],
    sessions: [],
    machines: [machine],
    machinesById: { [machine.id]: machine },
    colors: { green: "green", amber: "amber", red: "red", gray: "gray" },
    statusMeta: {} as Record<Status, { glyph: string; color: string }>,
    glyphStyleFor: () => "",
    canSetupProjectOn: () => true,
    selectProject: () => undefined,
    selectSession: () => undefined,
    startSessionForDeployment: () => undefined,
    setupProjectOnMachine: () => {
      setupCalls += 1;
    },
  });

  const pending = result.unset[0]!;
  expect(pending).toMatchObject({
    setupBusy: true,
    setupLabel: "Setting up…",
    setupDisabled: true,
    setupCursor: "not-allowed",
  });
  pending.onSetup();
  expect(setupCalls).toBe(0);
});

test("the header setup shortcut reflects the same machine-specific pending state", () => {
  let setupCalls = 0;
  const overview = projectOverviewState({
    project,
    activeSessionCount: 0,
    dirtyCount: 0,
    deployments: [],
    unset: [],
    firstUnset: machine,
    setupError: "",
    setupBusy: { [setupKey]: true },
    projectTab: "overview",
    overviewTabStyle: "",
    secretsTabStyle: "",
    discoveredSecretCount: 0,
    setupProject: () => {
      setupCalls += 1;
    },
    goOverview: () => undefined,
    goSecrets: () => undefined,
  });

  expect(overview).toMatchObject({
    setupBusy: true,
    setupLabel: "Setting up…",
    setupDisabled: true,
    setupCursor: "not-allowed",
  });
  overview.onSetup();
  expect(setupCalls).toBe(0);
});
