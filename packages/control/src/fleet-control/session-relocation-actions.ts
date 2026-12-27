import { sessionPlacement, type SessionRecord } from "@agent-canvas/shared";
import type { State } from "./types";

type Controller = {
  state: State;
  store: {
    snapshot: { sessions: SessionRecord[]; hosts: import("@agent-canvas/shared").HostRecord[] };
    loaded: boolean;
    startSessionRelocation: (
      request: import("@agent-canvas/shared").StartSessionRelocationRequest,
    ) => Promise<unknown>;
    retrySessionRelocation: (operationId: string) => Promise<unknown>;
  };
  setState: import("react").Component<State>["setState"];
};

function requestKey(sessionId: string) {
  return `relocation:${sessionId}:${globalThis.crypto?.randomUUID?.() ?? Date.now()}`;
}

export function openSessionRelocation(controller: Controller, sessionId: string) {
  const session = controller.store.snapshot.sessions.find((item) => item.id === sessionId);
  if (!session) return;
  const placement = sessionPlacement(session);
  const target = controller.store.snapshot.hosts.find(
    (host) =>
      host.id !== placement.ownerHostId &&
      host.status === "online" &&
      host.pairing?.state === "paired" &&
      !host.pairing.readOnly,
  );
  controller.setState({
    relocationSessionId: sessionId,
    relocationTargetHostId: target?.id ?? "",
    relocationTargetWorkspacePath: "",
    relocationBusy: false,
    relocationError: "",
  });
}

export function closeSessionRelocation(controller: Controller) {
  if (controller.state.relocationBusy) return;
  controller.setState({
    relocationSessionId: "",
    relocationTargetHostId: "",
    relocationTargetWorkspacePath: "",
    relocationError: "",
  });
}

export async function submitSessionRelocation(controller: Controller) {
  if (controller.state.relocationBusy || !controller.store.loaded) return;
  const session = controller.store.snapshot.sessions.find(
    (item) => item.id === controller.state.relocationSessionId,
  );
  if (!session || !controller.state.relocationTargetHostId) return;
  controller.setState({ relocationBusy: true, relocationError: "" });
  try {
    await controller.store.startSessionRelocation({
      idempotencyKey: requestKey(session.id),
      sessionId: session.id,
      targetHostId: controller.state.relocationTargetHostId,
      targetWorkspacePath: controller.state.relocationTargetWorkspacePath.trim() || undefined,
      expectedPlacementEpoch: sessionPlacement(session).epoch,
    });
    controller.setState({ relocationBusy: false, relocationSessionId: "", relocationError: "" });
  } catch (error) {
    controller.setState({
      relocationBusy: false,
      relocationError: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function retrySessionRelocation(controller: Controller, operationId: string) {
  if (controller.state.relocationBusy) return;
  controller.setState({ relocationBusy: true, relocationError: "" });
  try {
    await controller.store.retrySessionRelocation(operationId);
    controller.setState({ relocationBusy: false });
  } catch (error) {
    controller.setState({
      relocationBusy: false,
      relocationError: error instanceof Error ? error.message : String(error),
    });
  }
}
