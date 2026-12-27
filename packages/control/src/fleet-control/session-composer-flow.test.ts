import assert from "node:assert/strict";
import test from "node:test";
import type {
  FilesystemContextRecord,
  HostRecord,
  SessionLaunchOperation,
} from "@agent-canvas/shared";
import { buildComposerMenuModel } from "./composer-menu-model";
import { createInitialFleetState } from "./initial-state";
import {
  projectsAvailableOnMachine,
  selectedContextIdForCompose,
  selectedHostIdForCompose,
} from "./session-compose-helpers";
import { buildSessionComposerModel } from "./session-composer-model";
import type { Machine, Project, State } from "./types";

const machines: Machine[] = [
  {
    id: "host-a",
    name: "Machine A",
    addr: "a.local",
    os: "linux",
    local: false,
    status: "live",
    tools: ["claude"],
    allowedTools: ["claude"],
    approvedRoots: [],
    terminalPermission: true,
    readOnly: false,
    sessions: 0,
    load: 0,
    lastSeen: "now",
  },
  {
    id: "host-b",
    name: "Machine B",
    addr: "b.local",
    os: "linux",
    local: false,
    status: "live",
    tools: ["claude"],
    allowedTools: ["claude"],
    approvedRoots: [],
    terminalPermission: true,
    readOnly: false,
    sessions: 0,
    load: 0,
    lastSeen: "now",
  },
];

function project(id: string, name: string, deployments: [string, string][]): Project {
  return {
    id,
    name,
    repo: "local",
    branch: "main",
    deps: deployments.map(([machineId, contextId]) => ({
      machineId,
      contextId,
      machine: machineId,
      path: `/projects/${name}`,
      branch: "main",
      commit: "abc123",
      dirty: false,
      worktrees: 0,
      synced: "now",
    })),
  };
}

const projects = [
  project("alpha", "Alpha", [["host-a", "ctx-alpha-a"]]),
  project("beta", "Beta", [["host-b", "ctx-beta-b"]]),
  project("shared", "Shared", [
    ["host-a", "ctx-shared-a"],
    ["host-b", "ctx-shared-b"],
  ]),
];

test("project choices are limited to deployments on the selected machine", () => {
  assert.deepEqual(
    projectsAvailableOnMachine(projects, machines, "host-a").map(({ name }) => name),
    ["Alpha", "Shared"],
  );
  assert.deepEqual(
    projectsAvailableOnMachine(projects, machines, "host-b").map(({ name }) => name),
    ["Beta", "Shared"],
  );
  assert.deepEqual(projectsAvailableOnMachine(projects, machines, ""), []);
});

test("context selection never falls back across an explicit host boundary", () => {
  const contexts: FilesystemContextRecord[] = [
    {
      id: "ctx-beta-b",
      hostId: "host-b",
      type: "repo_main",
      label: "Beta",
      path: "/projects/Beta",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
    },
  ];

  assert.equal(
    selectedContextIdForCompose({
      contexts,
      selectedContextId: "",
      selectedProjectName: "Alpha",
      selectedProject: projects[0],
      hostId: "host-a",
    }),
    undefined,
  );
});

test("an explicit context must belong to the selected project as well as the host", () => {
  const contexts: FilesystemContextRecord[] = [
    {
      id: "ctx-alpha-a",
      hostId: "host-a",
      type: "repo_main",
      label: "Alpha",
      path: "/projects/Alpha",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "ctx-other-a",
      hostId: "host-a",
      type: "repo_main",
      label: "Other",
      path: "/projects/Other",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
    },
  ];

  assert.equal(
    selectedContextIdForCompose({
      contexts,
      selectedContextId: "ctx-other-a",
      selectedProjectName: "Alpha",
      selectedProject: projects[0],
      hostId: "host-a",
    }),
    "ctx-alpha-a",
  );
});

test("composer project menu only lists projects on the selected machine", () => {
  const state = {
    ...createInitialFleetState(),
    cHost: "host-b",
    menu: "project",
  } satisfies State;
  const model = buildComposerMenuModel({
    state,
    projects,
    machines,
    colors: { gray: "gray", green: "green", amber: "amber", red: "red" },
    toolColor: {},
    toolAvailability: () => ({ runnable: true, meta: "" }),
    setComposeValue: () => undefined,
    providerInstances: [],
    selectedProviderInstanceId: "",
    selectProviderInstance: () => undefined,
    openAddProfile: () => undefined,
    openManageProfiles: () => undefined,
    windowHeight: 800,
  });

  assert.deepEqual(
    model.cmItems.map(({ label }) => label),
    ["Beta", "Shared"],
  );
  assert.ok(model.hostList.every(({ value }) => value !== "round-robin"));
});

test("changing machines clears a project the new machine does not have", () => {
  let update: Partial<State> | undefined;
  const state = {
    ...createInitialFleetState(),
    cHost: "host-a",
    cProject: "Alpha",
    cContextId: "ctx-alpha-a",
    cPrompt: "Do the work",
    menu: "host",
    detailMode: "compose",
  } satisfies State;
  const controller = {
    store: { snapshot: { providerInstances: [] } },
    toolColor: {},
    toolAvailability: () => ({ runnable: true, meta: "" }),
    setState: (next: Partial<State>) => {
      update = next;
    },
    openAddProfile: () => undefined,
    openManageProfiles: () => undefined,
    openComposerMenu: () => undefined,
    selectedHostId: () => "host-a",
    presets: [],
    managedSkills: [],
    mcps: [],
    startSession: () => undefined,
  };
  const model = buildSessionComposerModel({
    controller,
    state,
    projects,
    machines,
    colors: { gray: "gray", green: "green", amber: "amber", red: "red" },
  });

  const machineB = model.cmenu.items.find(({ label }: { label: string }) => label === "Machine B");
  assert.ok(machineB);
  machineB.pick();
  assert.equal(update?.cHost, "host-b");
  assert.equal(update?.cProject, "");
  assert.equal(update?.cContextId, "");
});

test("changing machines keeps a project the new machine also has", () => {
  // Switching machines is nearly always "same work, other box". Clearing a
  // project that exists on both hosts forced a re-pick on every host switch.
  let update: Partial<State> | undefined;
  const state = {
    ...createInitialFleetState(),
    cHost: "host-a",
    cProject: "Shared",
    cContextId: "ctx-shared-a",
    cPrompt: "Do the work",
    menu: "host",
    detailMode: "compose",
  } satisfies State;
  const controller = {
    store: { snapshot: { providerInstances: [] } },
    toolColor: {},
    toolAvailability: () => ({ runnable: true, meta: "" }),
    setState: (next: Partial<State>) => {
      update = next;
    },
    openAddProfile: () => undefined,
    openManageProfiles: () => undefined,
    openComposerMenu: () => undefined,
    selectedHostId: () => "host-a",
    presets: [],
    managedSkills: [],
    mcps: [],
    startSession: () => undefined,
  };
  const model = buildSessionComposerModel({
    controller,
    state,
    projects,
    machines,
    colors: { gray: "gray", green: "green", amber: "amber", red: "red" },
  });

  const machineB = model.cmenu.items.find(({ label }: { label: string }) => label === "Machine B");
  assert.ok(machineB);
  machineB.pick();
  assert.equal(update?.cHost, "host-b");
  assert.equal(update?.cProject, undefined, "the project selection is left untouched");
  // The checkout is per host, so the context id still has to re-resolve.
  assert.equal(update?.cContextId, "");
});

test("offers one-click wt configuration and blocks an under-provisioned worktree start", () => {
  let provisioningStarts = 0;
  const state = {
    ...createInitialFleetState(),
    cHost: "host-a",
    cProject: "Alpha",
    cPrompt: "Do the work",
    cWorktree: true,
    detailMode: "compose",
  } satisfies State;
  const controller = {
    store: { snapshot: { providerInstances: [] } },
    toolColor: {},
    toolAvailability: () => ({ runnable: true, meta: "" }),
    setState: () => undefined,
    openAddProfile: () => undefined,
    openManageProfiles: () => undefined,
    openComposerMenu: () => undefined,
    selectedHostId: () => "host-a",
    presets: [],
    managedSkills: [],
    mcps: [],
    startSession: () => undefined,
    startWtProvisioningSession: () => {
      provisioningStarts += 1;
    },
  };
  const unprovisionedProjects: Project[] = [
    {
      ...projects[0],
      deps: projects[0].deps.map((deployment) => ({ ...deployment, wtProvisioned: false })),
    },
  ];
  const model = buildSessionComposerModel({
    controller,
    state,
    projects: unprovisionedProjects,
    machines: machines.map((machine) =>
      machine.id === "host-a" ? { ...machine, wtAvailable: true } : machine,
    ),
    colors: { gray: "gray", green: "green", amber: "amber", red: "red" },
  });

  assert.equal(model.startDisabled, true);
  assert.match(model.wtProvisioning?.message ?? "", /\.wt\/worktrees\.json/);
  model.wtProvisioning?.configure();
  assert.equal(provisioningStarts, 1);
});

test("launch operations stay newest-first and do not lock the fresh composer", () => {
  let canceled = "";
  let retried = "";
  let opened = "";
  const state = {
    ...createInitialFleetState(),
    cHost: "host-a",
    cProject: "Alpha",
    cPrompt: "Do the work",
    detailMode: "compose",
    sessionLaunchOperations: [
      {
        operationId: "launch-1",
        idempotencyKey: "one-click",
        submissionSequence: 1,
        hostId: "host-a",
        hostLabel: "Machine A",
        projectId: "alpha",
        projectLabel: "Alpha",
        contextId: "ctx-alpha-a",
        prompt: "Earlier draft",
      },
      {
        operationId: "launch-2",
        idempotencyKey: "second-click",
        submissionSequence: 2,
        hostId: "host-b",
        hostLabel: "Machine B",
        projectId: "beta",
        projectLabel: "Beta",
        contextId: "ctx-beta-b",
        prompt: "Second draft",
      },
      {
        operationId: "launch-3",
        idempotencyKey: "third-click",
        submissionSequence: 3,
        hostId: "host-b",
        hostLabel: "Machine B",
        projectId: "beta",
        projectLabel: "Beta",
        contextId: "ctx-beta-b",
        prompt: "Ready draft",
      },
    ],
  } satisfies State;
  const controller = {
    store: {
      snapshot: {
        providerInstances: [],
        sessionLaunches: [
          {
            id: "launch-1",
            idempotencyKey: "one-click",
            hostId: "host-a",
            repositoryKey: "host-a:alpha",
            reservedSessionId: "session-1",
            phase: "queued",
            message: "Queued behind another launch.",
            queuePosition: 2,
            attempt: 0,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            id: "launch-2",
            idempotencyKey: "second-click",
            hostId: "host-b",
            repositoryKey: "host-b:beta",
            reservedSessionId: "session-2",
            phase: "failed",
            message: "Launch failed.",
            attempt: 1,
            createdAt: "2026-01-01T00:01:00.000Z",
            updatedAt: "2026-01-01T00:01:00.000Z",
          },
          {
            id: "launch-3",
            idempotencyKey: "third-click",
            hostId: "host-b",
            repositoryKey: "host-b:beta",
            reservedSessionId: "session-3",
            sessionId: "session-3",
            phase: "ready",
            message: "Session ready.",
            attempt: 1,
            createdAt: "2026-01-01T00:02:00.000Z",
            updatedAt: "2026-01-01T00:02:00.000Z",
          },
        ],
      },
    },
    toolColor: {},
    toolAvailability: () => ({ runnable: true, meta: "" }),
    setState: () => undefined,
    openAddProfile: () => undefined,
    openManageProfiles: () => undefined,
    openComposerMenu: () => undefined,
    selectedHostId: () => "host-a",
    presets: [],
    managedSkills: [],
    mcps: [],
    startSession: () => undefined,
    cancelSessionLaunch: (id: string) => {
      canceled = id;
    },
    retrySessionLaunch: (id: string) => {
      retried = id;
    },
    selectSession: (id: string) => {
      opened = id;
    },
  };

  const model = buildSessionComposerModel({
    controller,
    state,
    projects: [projects[0], projects[1]],
    machines,
    colors: { gray: "gray", green: "green", amber: "amber", red: "red" },
  });

  assert.equal(model.startDisabled, false);
  assert.equal(model.startLabel, "Start");
  assert.deepEqual(
    model.launchOperations.map(({ operationId }) => operationId),
    ["launch-3", "launch-2", "launch-1"],
  );
  assert.equal(model.launchOperations[0]?.hostId, "host-b");
  assert.equal(model.launchOperations[0]?.projectId, "beta");
  assert.equal(model.launchOperations[1]?.retryable, true);
  assert.equal(model.launchOperations[2]?.hostId, "host-a");
  assert.equal(model.launchOperations[2]?.projectId, "alpha");
  assert.equal(model.launchOperations[2]?.queuePosition, 2);
  assert.equal(model.launchOperations[2]?.cancelable, true);
  model.launchOperations[2]?.cancel();
  assert.equal(canceled, "launch-1");
  model.launchOperations[1]?.retry();
  assert.equal(retried, "launch-2");
  model.launchOperations[0]?.open?.();
  assert.equal(opened, "session-3");
});

test("recovers actionable launches after reload and bounds terminal history", () => {
  const actions: string[] = [];
  const state = {
    ...createInitialFleetState(),
    cHost: "host-a",
    cProject: "Alpha",
    cPrompt: "A new mutable draft",
    detailMode: "compose",
  } satisfies State;
  const operation = (
    id: string,
    phase: SessionLaunchOperation["phase"],
    minute: number,
  ): SessionLaunchOperation => ({
    id,
    idempotencyKey: `${id}-key`,
    hostId: "host-a",
    projectId: "alpha",
    contextId: "ctx-alpha-a",
    prompt: `Prompt for ${id}`,
    repositoryKey: "host-a:alpha",
    reservedSessionId: `${id}-session`,
    sessionId: phase === "ready" ? `${id}-session` : undefined,
    phase,
    message: phase,
    attempt: 1,
    createdAt: `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
    updatedAt: `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
    completedAt:
      phase === "ready" || phase === "failed" || phase === "canceled"
        ? `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`
        : undefined,
  });
  const sessionLaunches = [
    operation("launch-active", "queued", 0),
    ...Array.from({ length: 7 }, (_, index) =>
      operation(
        `launch-terminal-${index + 1}`,
        index === 6 ? "ready" : index === 5 ? "failed" : "canceled",
        index + 1,
      ),
    ),
  ];
  const controller = {
    store: { snapshot: { providerInstances: [], sessionLaunches, sessions: [] } },
    toolColor: {},
    toolAvailability: () => ({ runnable: true, meta: "" }),
    setState: () => undefined,
    openAddProfile: () => undefined,
    openManageProfiles: () => undefined,
    openComposerMenu: () => undefined,
    selectedHostId: () => "host-a",
    presets: [],
    managedSkills: [],
    mcps: [],
    startSession: () => undefined,
    cancelSessionLaunch: (id: string) => actions.push(`cancel:${id}`),
    retrySessionLaunch: (id: string) => actions.push(`retry:${id}`),
    selectSession: (id: string) => actions.push(`open:${id}`),
  };

  const model = buildSessionComposerModel({
    controller,
    state,
    projects: [projects[0]],
    machines,
    colors: { gray: "gray", green: "green", amber: "amber", red: "red" },
  });

  assert.equal(model.cPrompt, "A new mutable draft");
  assert.equal(model.launchOperations.length, 6);
  assert.ok(model.launchOperations.some(({ operationId }) => operationId === "launch-active"));
  assert.ok(!model.launchOperations.some(({ operationId }) => operationId === "launch-terminal-1"));
  const active = model.launchOperations.find(({ operationId }) => operationId === "launch-active");
  const failed = model.launchOperations.find(
    ({ operationId }) => operationId === "launch-terminal-6",
  );
  const ready = model.launchOperations.find(
    ({ operationId }) => operationId === "launch-terminal-7",
  );
  assert.equal(active?.hostLabel, "Machine A");
  assert.equal(active?.projectLabel, "Alpha");
  assert.equal(active?.prompt, "Prompt for launch-active");
  active?.cancel();
  failed?.retry();
  ready?.open?.();
  assert.deepEqual(actions, [
    "cancel:launch-active",
    "retry:launch-terminal-6",
    "open:launch-terminal-7-session",
  ]);
});

test("blocks modes a legacy daemon or selected transport cannot enforce", () => {
  const state = {
    ...createInitialFleetState(),
    cHost: "host-a",
    cProject: "Alpha",
    cPrompt: "Do the work",
    cProviderInstanceId: "claude-code",
    cRuntimeMode: "auto",
    detailMode: "compose",
  } satisfies State;
  const controller = {
    store: {
      snapshot: {
        providerInstances: [
          {
            id: "claude-code",
            kind: "claude-code",
            hostId: "host-a",
            label: "Claude PTY",
            transport: "claude-pty",
            config: {},
            enabled: true,
            createdAt: "2026-08-06T00:00:00.000Z",
            updatedAt: "2026-08-06T00:00:00.000Z",
          },
        ],
      },
    },
    toolColor: {},
    toolAvailability: () => ({ runnable: true, meta: "" }),
    setState: () => undefined,
    openAddProfile: () => undefined,
    openManageProfiles: () => undefined,
    openComposerMenu: () => undefined,
    selectedHostId: () => "host-a",
    presets: [],
    managedSkills: [],
    mcps: [],
    startSession: () => undefined,
  };
  const legacyModel = buildSessionComposerModel({
    controller,
    state,
    projects: [projects[0]],
    machines,
    colors: { gray: "gray", green: "green", amber: "amber", red: "red" },
  });
  assert.equal(legacyModel.startDisabled, true);
  assert.match(legacyModel.runtimeModeWarning, /cannot enforce/);

  const currentModel = buildSessionComposerModel({
    controller,
    state,
    projects: [projects[0]],
    machines: machines.map((machine) => ({
      ...machine,
      runtimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
    })),
    colors: { gray: "gray", green: "green", amber: "amber", red: "red" },
  });
  assert.equal(currentModel.runtimeModeWarning, "");
  assert.equal(currentModel.startDisabled, false);
});

test("shows the Chrome option only for the Claude PTY transport", () => {
  const providerInstances = [
    {
      id: "claude-sdk",
      kind: "claude-code" as const,
      hostId: "host-a",
      label: "Claude SDK",
      transport: "claude-sdk" as const,
      config: {},
      enabled: true,
      createdAt: "2026-08-06T00:00:00.000Z",
      updatedAt: "2026-08-06T00:00:00.000Z",
    },
    {
      id: "claude-code",
      kind: "claude-code" as const,
      hostId: "host-a",
      label: "Claude PTY",
      transport: "claude-pty" as const,
      config: {},
      enabled: true,
      createdAt: "2026-08-06T00:00:00.000Z",
      updatedAt: "2026-08-06T00:00:00.000Z",
    },
  ];
  const controller = {
    store: { snapshot: { providerInstances } },
    toolColor: {},
    toolAvailability: () => ({ runnable: true, meta: "" }),
    setState: () => undefined,
    openAddProfile: () => undefined,
    openManageProfiles: () => undefined,
    openComposerMenu: () => undefined,
    selectedHostId: () => "host-a",
    presets: [],
    managedSkills: [],
    mcps: [],
    startSession: () => undefined,
  };
  const baseState = {
    ...createInitialFleetState(),
    cHost: "host-a",
    cProject: "Alpha",
    cPrompt: "Do the work",
    cTool: "claude",
    detailMode: "compose" as const,
  };

  const sdkModel = buildSessionComposerModel({
    controller,
    state: { ...baseState, cProviderInstanceId: "claude-sdk" },
    projects: [projects[0]],
    machines,
    colors: { gray: "gray", green: "green", amber: "amber", red: "red" },
  });
  const ptyModel = buildSessionComposerModel({
    controller,
    state: { ...baseState, cProviderInstanceId: "claude-code" },
    projects: [projects[0]],
    machines,
    colors: { gray: "gray", green: "green", amber: "amber", red: "red" },
  });

  assert.equal(sdkModel.chromeVisible, false);
  assert.equal(ptyModel.chromeVisible, true);
});

test("context and host resolution never fall back across machines", () => {
  const contexts = [
    { id: "ctx-alpha-a", hostId: "host-a" },
    { id: "ctx-beta-b", hostId: "host-b" },
  ] as FilesystemContextRecord[];
  assert.equal(
    selectedContextIdForCompose({
      contexts,
      selectedContextId: "ctx-alpha-a",
      selectedProjectName: "Alpha",
      selectedProject: projects[0],
      hostId: "host-b",
    }),
    undefined,
  );

  const hosts = machines.map(({ id, name }) => ({ id, name })) as HostRecord[];
  assert.equal(
    selectedHostIdForCompose({
      hosts,
      machines,
      selectedHost: "missing-host",
      tool: "claude",
    }),
    undefined,
  );
});

test("context resolution prefers the main checkout over an older worktree deployment", () => {
  const contexts = [
    {
      id: "ctx-old-worktree",
      hostId: "host-a",
      path: "/projects/alpha-old",
      type: "repo_worktree",
    },
    {
      id: "ctx-main",
      hostId: "host-a",
      path: "/projects/alpha",
      type: "repo_main",
    },
  ] as FilesystemContextRecord[];
  const selectedProject: Project = {
    ...projects[0],
    deps: [
      { ...projects[0].deps[0], contextId: "ctx-old-worktree", wtProvisioned: false },
      { ...projects[0].deps[0], contextId: "ctx-main", wtProvisioned: true },
    ],
  };

  assert.equal(
    selectedContextIdForCompose({
      contexts,
      selectedContextId: "",
      selectedProjectName: selectedProject.name,
      selectedProject,
      hostId: "host-a",
    }),
    "ctx-main",
  );
});
