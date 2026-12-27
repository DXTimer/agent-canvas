/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect, test } from "bun:test";
import type { SessionLaunchOperation, StartSessionRequest } from "@agent-canvas/shared";
import { createInitialFleetState } from "./initial-state";
import {
  acceptedSessionLaunchState,
  captureSessionLaunchSubmission,
} from "./session-launch-composer-state";
import {
  cancelSessionLaunch,
  newSession,
  newSessionForProject,
  retrySessionLaunch,
  startSession,
} from "./session-compose-controller-methods";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function operation(
  id: string,
  idempotencyKey: string,
  hostId: string,
  phase: SessionLaunchOperation["phase"] = "queued",
): SessionLaunchOperation {
  return {
    id,
    idempotencyKey,
    hostId,
    repositoryKey: `${hostId}:project`,
    reservedSessionId: `${id}-session`,
    phase,
    message: phase === "queued" ? "Queued." : phase,
    attempt: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function composerController(
  enqueueSessionLaunch: (idempotencyKey: string, request: StartSessionRequest) => Promise<any>,
) {
  const projects = [
    { id: "project-a", name: "Project A" },
    { id: "project-b", name: "Project B" },
  ];
  const controller: any = {
    state: {
      ...createInitialFleetState(),
      detailMode: "compose",
      cTool: "codex",
      cHost: "host-a",
      cProject: "project-a",
      cContextId: "ctx-a",
      cPrompt: "first draft",
    },
    sessionEnqueueInFlight: false,
    sessionLaunchActionInFlightIds: new Set<string>(),
    enqueueSessionLaunch,
    store: {
      loaded: true,
      snapshot: { hosts: [], contexts: [], sessionLaunches: [] },
      applyDelta(delta: any) {
        const launches = controller.store.snapshot.sessionLaunches;
        const index = launches.findIndex((candidate: any) => candidate.id === delta.operation.id);
        if (index >= 0) launches[index] = delta.operation;
        else launches.push(delta.operation);
      },
      load: async () => undefined,
    },
    currentMachines: () => [
      { id: "host-a", name: "Machine A" },
      { id: "host-b", name: "Machine B" },
    ],
    currentProjects: () => projects,
    selectedHostId: () => controller.state.cHost,
    selectedProjectForCompose: () =>
      projects.find((candidate) => candidate.id === controller.state.cProject),
    selectedContextId: (hostId: string) => (hostId === "host-a" ? "ctx-a" : "ctx-b"),
    runtimeAdapter: () => "codex-cli",
    toolAvailability: () => ({ runnable: true, meta: "" }),
    setState(update: any) {
      Object.assign(
        controller.state,
        typeof update === "function" ? update(controller.state) : update,
      );
    },
  };
  return controller;
}

test("two back-to-back starts enqueue independent drafts on different hosts", async () => {
  const requests: { idempotencyKey: string; request: StartSessionRequest }[] = [];
  const controller = composerController(async (idempotencyKey, request) => {
    requests.push({ idempotencyKey, request });
    return {
      operation: operation(`launch-${requests.length}`, idempotencyKey, request.hostId ?? ""),
    };
  });
  controller.state.cRuntimeMode = "auto";

  await startSession(controller);
  expect(controller.state.cPrompt).toBe("");
  expect(controller.state.cRuntimeMode).toBe("auto");

  Object.assign(controller.state, {
    cHost: "host-b",
    cProject: "project-b",
    cContextId: "ctx-b",
    cPrompt: "second draft",
  });
  await startSession(controller);

  expect(requests.map(({ request }) => request.hostId)).toEqual(["host-a", "host-b"]);
  expect(requests.map(({ request }) => request.projectId)).toEqual(["project-a", "project-b"]);
  expect(new Set(requests.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(2);
  expect(controller.state.sessionLaunchOperations.map((launch: any) => launch.operationId)).toEqual(
    ["launch-1", "launch-2"],
  );
});

test("captured host, project, and context stay immutable after draft edits", async () => {
  const enqueue = deferred<{ operation: SessionLaunchOperation }>();
  let capturedRequest: StartSessionRequest | undefined;
  let capturedKey = "";
  const controller = composerController(async (idempotencyKey, request) => {
    capturedKey = idempotencyKey;
    capturedRequest = request;
    return enqueue.promise;
  });

  const started = startSession(controller);
  Object.assign(controller.state, {
    cHost: "host-b",
    cProject: "project-b",
    cContextId: "ctx-b",
    cPrompt: "edited while enqueueing",
  });
  enqueue.resolve({ operation: operation("launch-a", capturedKey, "host-a") });
  await started;

  expect(capturedRequest?.hostId).toBe("host-a");
  expect(capturedRequest?.projectId).toBe("project-a");
  expect(capturedRequest?.contextId).toBe("ctx-a");
  expect(controller.state.sessionLaunchOperations[0]).toMatchObject({
    operationId: "launch-a",
    hostId: "host-a",
    projectId: "project-a",
    contextId: "ctx-a",
  });
  expect(controller.state.cPrompt).toBe("edited while enqueueing");
});

test("duplicate Start clicks are suppressed only while the enqueue request is in flight", async () => {
  const first = deferred<{ operation: SessionLaunchOperation }>();
  let calls = 0;
  let firstKey = "";
  const controller = composerController(async (idempotencyKey, request) => {
    calls += 1;
    firstKey = idempotencyKey;
    if (calls === 1) return first.promise;
    return { operation: operation(`launch-${calls}`, idempotencyKey, request.hostId ?? "") };
  });

  const firstStart = startSession(controller);
  const duplicateStart = startSession(controller);
  expect(calls).toBe(1);
  expect(await duplicateStart).toBeUndefined();

  first.resolve({ operation: operation("launch-1", firstKey, "host-a") });
  await firstStart;
  controller.state.cPrompt = "next accepted draft";
  await startSession(controller);

  expect(calls).toBe(2);
});

test("a new composer restores the last successful runtime mode, not an unsubmitted edit", () => {
  const controller = composerController(async () => {
    throw new Error("unused");
  });
  controller.state.cRuntimeMode = "full-access";
  controller.readSessionRuntimeMode = () => "auto";

  newSession(controller);

  expect(controller.state.cRuntimeMode).toBe("auto");
});

test("a project shortcut prefills the canonical project and changes host only when needed", () => {
  const controller = composerController(async () => {
    throw new Error("unused");
  });
  controller.state.cHost = "host-a";
  controller.state.cProject = "project-a";
  controller.state.cContextId = "old-context";
  controller.state.cWorktree = true;
  controller.state.cProviderInstanceId = "codex-app-server";
  controller.readSessionRuntimeMode = () => "auto-accept-edits";
  controller.currentProjects = () => [
    {
      id: "project-a",
      name: "Project A",
      deps: [{ machineId: "host-a" }],
    },
    {
      id: "project-b",
      name: "Project B",
      deps: [{ machineId: "host-b" }],
    },
  ];
  controller.currentMachines = () => [
    {
      id: "host-a",
      name: "Machine A",
      status: "live",
      readOnly: false,
      tools: ["codex"],
      allowedTools: ["codex"],
    },
    {
      id: "host-b",
      name: "Machine B",
      status: "live",
      readOnly: false,
      tools: ["codex"],
      allowedTools: ["codex"],
    },
  ];

  expect(newSessionForProject(controller, "project-b")).toBe(true);
  expect(controller.state).toMatchObject({
    detailMode: "compose",
    cProject: "project-b",
    cHost: "host-b",
    cContextId: "",
    cWorktree: true,
    cTool: "codex",
    cProviderInstanceId: "codex-app-server",
    cRuntimeMode: "auto-accept-edits",
  });
  expect(controller.state.cPrompt).toBe("first draft");
});

test("a project shortcut refuses an unavailable project instead of falling back", () => {
  const controller = composerController(async () => {
    throw new Error("unused");
  });
  const before = { ...controller.state };

  expect(newSessionForProject(controller, "missing-project")).toBe(false);
  expect(controller.state).toEqual(before);
});

test("an older enqueue response cannot clear a project shortcut draft", async () => {
  const enqueue = deferred<{ operation: SessionLaunchOperation }>();
  let capturedKey = "";
  const controller = composerController(async (idempotencyKey) => {
    capturedKey = idempotencyKey;
    return enqueue.promise;
  });
  controller.currentProjects = () => [
    {
      id: "project-a",
      name: "Project A",
      deps: [{ machineId: "host-a" }],
    },
    {
      id: "project-b",
      name: "Project B",
      deps: [{ machineId: "host-b" }],
    },
  ];

  const started = startSession(controller);
  expect(newSessionForProject(controller, "project-b")).toBe(true);
  controller.state.cPrompt = "new project draft";
  enqueue.resolve({ operation: operation("launch-old", capturedKey, "host-a") });
  await started;

  expect(controller.state).toMatchObject({
    detailMode: "compose",
    cProject: "project-b",
    cHost: "host-b",
    cPrompt: "new project draft",
  });
});

test("retry and cancel requests retain operation-scoped pending and errors", async () => {
  const controller = composerController(async () => {
    throw new Error("unused");
  });
  controller.cancelSessionLaunchRequest = async (id: string) => ({
    operation: operation(id, `${id}-key`, "host-a", "canceled"),
  });
  controller.retrySessionLaunchRequest = async () => {
    throw new Error("retry transport unavailable");
  };

  await cancelSessionLaunch(controller, "launch-a");
  await retrySessionLaunch(controller, "launch-b");

  expect(controller.store.snapshot.sessionLaunches[0]?.id).toBe("launch-a");
  expect(controller.state.sessionLaunchActionPendingIds).toEqual([]);
  expect(controller.state.sessionLaunchActionErrors["launch-a"]).toBe("");
  expect(controller.state.sessionLaunchActionErrors["launch-b"]).toMatch(
    /retry transport unavailable/,
  );
});

test("an older enqueue response cannot clear the newer launch autofocus", () => {
  const firstState = {
    ...createInitialFleetState(),
    detailMode: "compose" as const,
    cTool: "codex",
    cHost: "host-a",
    cProject: "project-a",
    cContextId: "ctx-a",
    cPrompt: "first draft",
  };
  const first = captureSessionLaunchSubmission({
    state: firstState,
    idempotencyKey: "first-key",
    submissionSequence: 1,
    request: {
      hostId: "host-a",
      projectId: "project-a",
      contextId: "ctx-a",
      runtimeAdapter: "codex-cli",
      prompt: "first draft",
    },
    hostId: "host-a",
    hostLabel: "Machine A",
    projectId: "project-a",
    projectLabel: "Project A",
    contextId: "ctx-a",
    prompt: "first draft",
    preserveDraft: false,
  });
  const secondState = {
    ...firstState,
    cHost: "host-b",
    cProject: "project-b",
    cContextId: "ctx-b",
    cPrompt: "second draft",
  };
  const second = captureSessionLaunchSubmission({
    state: secondState,
    idempotencyKey: "second-key",
    submissionSequence: 2,
    request: {
      hostId: "host-b",
      projectId: "project-b",
      contextId: "ctx-b",
      runtimeAdapter: "codex-cli",
      prompt: "second draft",
    },
    hostId: "host-b",
    hostLabel: "Machine B",
    projectId: "project-b",
    projectLabel: "Project B",
    contextId: "ctx-b",
    prompt: "second draft",
    preserveDraft: false,
  });

  const current: any = { ...secondState };
  Object.assign(
    current,
    acceptedSessionLaunchState(current, second, operation("launch-b", "second-key", "host-b")),
  );
  expect(current.sessionLaunchAutoFocus?.operationId).toBe("launch-b");

  Object.assign(
    current,
    acceptedSessionLaunchState(current, first, operation("launch-a", "first-key", "host-a")),
  );
  expect(current.sessionLaunchOperations.map((launch: any) => launch.operationId)).toEqual([
    "launch-b",
    "launch-a",
  ]);
  expect(current.sessionLaunchAutoFocus?.operationId).toBe("launch-b");
  expect(current.cPrompt).toBe("");
});

test("rich launch propagates actionable enqueue failures without clearing the captured draft", async () => {
  const controller = composerController(async () => {
    throw new Error("Browser origin is not allowed.");
  });
  controller.state.cInitialInput = {
    text: "first draft",
    attachments: [{ id: "copied-file", type: "resource", name: "spec.txt" }],
  };
  controller.state.cInitialDraftId = "submission-draft";
  await expect(startSession(controller, { throwOnFailure: true })).rejects.toThrow(
    "Browser origin is not allowed.",
  );
  expect(controller.state.cPrompt).toBe("first draft");
  expect(controller.state.cInitialInput.attachments[0].id).toBe("copied-file");
  expect(controller.state.cInitialDraftId).toBe("submission-draft");
  expect(controller.sessionEnqueueInFlight).toBe(false);
});
