import * as api from "../data/client";
import type { Harness } from "../data/library";
import type { State } from "./types";

export {
  deleteEditingLibraryMcpAction,
  submitLibraryMcpEditorAction,
} from "./library-mcp-editor-actions";

type StateUpdate = Partial<State> | ((state: State) => Partial<State>);
type SetControlState = (update: StateUpdate) => void;

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function setLibraryUpdated(setState: SetControlState) {
  setState((state) => ({ tick: state.tick + 1, libraryError: "" }));
}

type LibraryFrom<T extends (...args: never[]) => Promise<{ library: unknown }>> = Awaited<
  ReturnType<T>
>["library"];

export async function syncLibraryMcpAction({
  id,
  setState,
  applyLibrary,
}: {
  id: string;
  setState: SetControlState;
  applyLibrary: (library: LibraryFrom<typeof api.syncLibraryMcp>) => void;
}) {
  try {
    const response = await api.syncLibraryMcp(id);
    applyLibrary(response.library);
    setLibraryUpdated(setState);
    return;
  } catch (error) {
    setState({ libraryError: errorMessage(error) });
  }
}

export async function installLibraryMcpOnNodeAction({
  id,
  node,
  setState,
  applyLibrary,
}: {
  id: string;
  node: string;
  setState: SetControlState;
  applyLibrary: (library: LibraryFrom<typeof api.syncLibraryMcp>) => void;
}) {
  try {
    const response = await api.syncLibraryMcp(id, { hostId: node });
    applyLibrary(response.library);
    setLibraryUpdated(setState);
    return;
  } catch (error) {
    setState({ libraryError: errorMessage(error) });
  }
}

export async function restartLibraryMcpAction({
  id,
  setState,
  applyLibrary,
}: {
  id: string;
  setState: SetControlState;
  applyLibrary: (library: LibraryFrom<typeof api.restartLibraryMcp>) => void;
}) {
  try {
    const response = await api.restartLibraryMcp(id);
    applyLibrary(response.library);
    setLibraryUpdated(setState);
    return;
  } catch (error) {
    setState({ libraryError: errorMessage(error) });
  }
}

export async function scanLibraryMcpsAction({
  setState,
  applyLibrary,
}: {
  setState: SetControlState;
  applyLibrary: (library: LibraryFrom<typeof api.scanLibraryMcps>) => void;
}) {
  try {
    const response = await api.scanLibraryMcps();
    applyLibrary(response.library);
    setLibraryUpdated(setState);
  } catch (error) {
    setState({ libraryError: errorMessage(error) });
  }
}

export async function activateLibraryMcpAction({
  id,
  harness,
  scope,
  projectPath,
  setState,
  applyLibrary,
}: {
  id: string;
  harness: Harness;
  scope: "global" | "project";
  projectPath?: string;
  setState: SetControlState;
  applyLibrary: (library: LibraryFrom<typeof api.activateLibraryMcp>) => void;
}) {
  try {
    const response = await api.activateLibraryMcp(id, { harness, scope, projectPath });
    applyLibrary(response.library);
    setLibraryUpdated(setState);
  } catch (error) {
    setState({ libraryError: errorMessage(error) });
  }
}

export async function yankLibraryMcpActivationAction({
  id,
  setState,
  applyLibrary,
}: {
  id: string;
  setState: SetControlState;
  applyLibrary: (library: LibraryFrom<typeof api.yankLibraryMcpActivation>) => void;
}) {
  try {
    const response = await api.yankLibraryMcpActivation(id);
    applyLibrary(response.library);
    setLibraryUpdated(setState);
  } catch (error) {
    setState({ libraryError: errorMessage(error) });
  }
}

export async function toggleLibraryMcpActivationAction({
  id,
  enabled,
  setState,
  applyLibrary,
}: {
  id: string;
  enabled: boolean;
  setState: SetControlState;
  applyLibrary: (library: LibraryFrom<typeof api.toggleLibraryMcpActivation>) => void;
}) {
  try {
    const response = await api.toggleLibraryMcpActivation(id, { enabled });
    applyLibrary(response.library);
    setLibraryUpdated(setState);
  } catch (error) {
    setState({ libraryError: errorMessage(error) });
  }
}
