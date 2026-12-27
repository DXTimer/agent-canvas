import { expect, test } from "bun:test";
import type { State } from "./types";
import {
  projectDeploymentSetupKey,
  setupProjectDeploymentAction,
  submitAddProjectAction,
} from "./add-project-actions";

function stateHarness(initial: Partial<State> = {}) {
  let state = {
    projectSetupError: "previous failure",
    projectSetupBusy: {},
    ...initial,
  } as State;
  return {
    get state() {
      return state;
    },
    setState(update: Partial<State> | ((state: State) => Partial<State>)) {
      state = { ...state, ...(typeof update === "function" ? update(state) : update) };
    },
  };
}

test("setup acknowledges immediately and suppresses a repeated in-flight request", async () => {
  const harness = stateHarness();
  const inFlight = new Set<string>();
  const setupKey = projectDeploymentSetupKey("project-1", "machine-1");
  let finishSetup!: () => void;
  const setupPending = new Promise<void>((resolve) => (finishSetup = resolve));
  let setupCalls = 0;
  let reloadCalls = 0;
  const run = () =>
    setupProjectDeploymentAction({
      projectId: "project-1",
      machineId: "machine-1",
      storeLoaded: true,
      inFlight,
      setState: (update) => harness.setState(update),
      reloadStore: async () => {
        reloadCalls += 1;
      },
      setupDeployment: async () => {
        setupCalls += 1;
        await setupPending;
        return undefined as never;
      },
    });

  const first = run();
  expect(harness.state.projectSetupError).toBe("");
  expect(harness.state.projectSetupBusy).toEqual({ [setupKey]: true });

  await run();
  expect(setupCalls).toBe(1);

  finishSetup();
  await first;
  expect(reloadCalls).toBe(1);
  expect(harness.state.projectSetupBusy).toEqual({});
  expect(inFlight.size).toBe(0);
});

test("setup clears its busy state and keeps a useful failure message", async () => {
  const harness = stateHarness();

  await setupProjectDeploymentAction({
    projectId: "project-1",
    machineId: "machine-1",
    storeLoaded: true,
    inFlight: new Set(),
    setState: (update) => harness.setState(update),
    reloadStore: async () => undefined,
    setupDeployment: async () => {
      throw new Error("Mac Mini did not respond");
    },
  });

  expect(harness.state.projectSetupBusy).toEqual({});
  expect(harness.state.projectSetupError).toBe("setup failed: Mac Mini did not respond");
});

test("adding a project requires an explicit repository URL or folder path", async () => {
  const harness = stateHarness({ apSrc: "local", apRepo: "" });
  let reloadCalls = 0;

  await submitAddProjectAction({
    state: harness.state,
    storeLoaded: true,
    setupCapableMachines: [],
    inFlight: new Set(),
    setState: (update) => harness.setState(update),
    reloadStore: async () => {
      reloadCalls += 1;
    },
  });

  expect(harness.state.apError).toBe("Enter the path to an existing folder.");
  expect(reloadCalls).toBe(0);
});

test("adding a project shows busy feedback immediately and suppresses duplicate submits", async () => {
  const harness = stateHarness({
    addProjectOpen: true,
    apBusy: false,
    apError: "previous failure",
    apName: "sample-project",
    apSrc: "git",
    apRepo: "git@example.com:sample-project.git",
    apSel: {},
    apPaths: {},
  });
  const inFlight = new Set<string>();
  let finishAdd!: () => void;
  const addPending = new Promise<void>((resolve) => (finishAdd = resolve));
  let addCalls = 0;
  let reloadCalls = 0;
  const run = () =>
    submitAddProjectAction({
      state: harness.state,
      storeLoaded: true,
      setupCapableMachines: [],
      inFlight,
      setState: (update) => harness.setState(update),
      reloadStore: async () => {
        reloadCalls += 1;
      },
      addProject: async () => {
        addCalls += 1;
        await addPending;
        return undefined as never;
      },
    });

  const first = run();
  expect(harness.state.apBusy).toBe(true);
  expect(harness.state.apError).toBe("");
  expect(inFlight.size).toBe(1);

  await run();
  expect(addCalls).toBe(1);

  finishAdd();
  await first;
  expect(reloadCalls).toBe(1);
  expect(harness.state.apBusy).toBe(false);
  expect(harness.state.addProjectOpen).toBe(false);
  expect(inFlight.size).toBe(0);
});

test("adding a project clears busy feedback and leaves the failure visible", async () => {
  const harness = stateHarness({
    addProjectOpen: true,
    apBusy: false,
    apName: "sample-project",
    apSrc: "git",
    apRepo: "git@example.com:sample-project.git",
    apSel: {},
    apPaths: {},
  });

  await submitAddProjectAction({
    state: harness.state,
    storeLoaded: true,
    setupCapableMachines: [],
    inFlight: new Set(),
    setState: (update) => harness.setState(update),
    reloadStore: async () => undefined,
    addProject: async () => {
      throw new Error("Mac Mini did not respond");
    },
  });

  expect(harness.state.apBusy).toBe(false);
  expect(harness.state.addProjectOpen).toBe(true);
  expect(harness.state.apError).toBe("add failed: Mac Mini did not respond");
});
