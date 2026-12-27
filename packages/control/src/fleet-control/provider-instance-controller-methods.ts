import type {
  CreateProviderInstanceRequest,
  UpdateProviderInstanceRequest,
} from "@agent-canvas/shared";
import type { FleetStore } from "../data/store";
import type { SetFleetState } from "./types";

// Controller glue for the Providers/Profiles management modal. Opening it kicks
// off a fetch of the FULL catalog (enabled + disabled) so a disabled profile can
// be re-enabled; the CRUD passthroughs delegate to the store, whose emit re-renders
// the class component (and refreshes the composer picker's enabled subset live).

type ProviderInstanceController = {
  setState: SetFleetState;
  store: Pick<
    FleetStore,
    | "loadProviderInstances"
    | "createProviderInstance"
    | "updateProviderInstance"
    | "deleteProviderInstance"
  >;
};

export function openManageProfiles(controller: ProviderInstanceController) {
  void controller.store.loadProviderInstances().catch(() => undefined);
  controller.setState({
    menu: null,
    comboQ: "",
    settingsSection: "providers",
    providersAdding: false,
  });
}

export function openAddProfile(controller: ProviderInstanceController) {
  void controller.store.loadProviderInstances().catch(() => undefined);
  controller.setState({
    menu: null,
    comboQ: "",
    settingsSection: "providers",
    providersAdding: true,
  });
}

export function closeProfilesPanel(controller: ProviderInstanceController) {
  controller.setState({ providersAdding: false });
}

export function createProviderInstance(
  controller: ProviderInstanceController,
  request: CreateProviderInstanceRequest,
) {
  return controller.store.createProviderInstance(request);
}

export function updateProviderInstance(
  controller: ProviderInstanceController,
  id: string,
  request: UpdateProviderInstanceRequest,
  hostId?: string,
) {
  return controller.store.updateProviderInstance(id, request, hostId);
}

export function deleteProviderInstance(
  controller: ProviderInstanceController,
  id: string,
  hostId?: string,
) {
  return controller.store.deleteProviderInstance(id, hostId);
}
