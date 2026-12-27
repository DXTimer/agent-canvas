import type { Machine, State } from "./types";

export function createAddProjectRequest(state: State, setupCapableMachines: Machine[]) {
  const name = (state.apName || "new-project")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-");
  return {
    name,
    source:
      state.apSrc === "git"
        ? { kind: "git" as const, repoUrl: state.apRepo.trim() }
        : { kind: "local" as const, path: state.apRepo.trim() },
    deployments: setupCapableMachines
      .filter((machine) => state.apSel[machine.id])
      .map((machine) => {
        const path = state.apPaths[machine.id]?.trim();
        return { hostId: machine.id, ...(path ? { path } : {}) };
      }),
  };
}

export const resetAddProjectState = {
  addProjectOpen: false,
  view: "projects",
  apName: "",
  apRepo: "",
  apSel: {},
  apPaths: {},
  apBusy: false,
  apError: "",
} satisfies Partial<State>;
