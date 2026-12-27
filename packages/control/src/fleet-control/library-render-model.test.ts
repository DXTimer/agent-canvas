import { expect, test } from "bun:test";
import { createInitialFleetState } from "./initial-state";
import { buildLibraryRenderModel } from "./library-render-model";

test("Skills Manager offers paired fleet hosts before their Library inventory arrives", () => {
  const controller = {
    libNodes: ["local"],
    libMachines: [{ id: "local", status: "live" }],
    skills: [],
    managedSkills: [],
    mcps: [],
    plugins: [],
    presets: [],
    setups: [],
    store: {
      snapshot: {
        hosts: [
          { id: "local", name: "Laptop", reachableVia: "local" },
          { id: "remote", name: "Mac mini", pairing: { state: "paired" } },
          {
            id: "offline",
            name: "Offline Mac",
            status: "offline",
            pairing: { state: "paired" },
          },
          { id: "unpaired", name: "Discovered host", pairing: { state: "unpaired" } },
        ],
      },
    },
    currentProjects: () => [],
    defaultImportHostId: () => "local",
  };

  const model = buildLibraryRenderModel.call(controller, createInitialFleetState("library"));

  expect(model.skillHostOptions).toEqual([
    { value: "local", label: "Laptop" },
    { value: "remote", label: "Mac mini" },
    { value: "offline", label: "Offline Mac" },
  ]);
});
