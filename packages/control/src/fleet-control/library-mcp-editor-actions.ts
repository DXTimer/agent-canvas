import * as api from "../data/client";
import type { State } from "./types";
import { mcpDefinitionRequestFromState, validateMcpDefinitionRequest } from "./mcp-editor-state";

type StateUpdate = Partial<State> | ((state: State) => Partial<State>);
type SetControlState = (update: StateUpdate) => void;

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

type LibraryFrom<T extends (...args: never[]) => Promise<{ library: unknown }>> = Awaited<
  ReturnType<T>
>["library"];

export async function submitLibraryMcpEditorAction({
  state,
  setState,
  applyLibrary,
}: {
  state: State;
  setState: SetControlState;
  applyLibrary: (
    library: LibraryFrom<
      typeof api.updateLibraryMcpDefinition | typeof api.createLibraryMcpDefinition
    >,
  ) => void;
}) {
  if (state.mcpBusy) return;
  let request: ReturnType<typeof mcpDefinitionRequestFromState>;
  try {
    request = mcpDefinitionRequestFromState(state);
    validateMcpDefinitionRequest(request);
  } catch (error) {
    setState({ mcpError: errorMessage(error) });
    return;
  }
  setState({ mcpBusy: true, mcpError: "" });
  try {
    const response =
      state.mcpEditorMode === "edit" && state.mcpEditingId
        ? await api.updateLibraryMcpDefinition(state.mcpEditingId, request)
        : await api.createLibraryMcpDefinition(request);
    applyLibrary(response.library);
    setState((current) => ({
      mcpBusy: false,
      mcpEditorOpen: false,
      mcpDeleteConfirm: false,
      libraryError: "",
      tick: current.tick + 1,
    }));
  } catch (error) {
    setState({ mcpBusy: false, mcpError: errorMessage(error) });
  }
}

export async function deleteEditingLibraryMcpAction({
  state,
  setState,
  applyLibrary,
}: {
  state: State;
  setState: SetControlState;
  applyLibrary: (library: LibraryFrom<typeof api.forgetLibraryMcpDefinition>) => void;
}) {
  if (state.mcpBusy || !state.mcpEditingId) return;
  if (!state.mcpDeleteConfirm) {
    setState({ mcpDeleteConfirm: true });
    return;
  }
  setState({ mcpBusy: true, mcpError: "" });
  try {
    const response = await api.forgetLibraryMcpDefinition(state.mcpEditingId);
    applyLibrary(response.library);
    setState((current) => ({
      mcpBusy: false,
      mcpEditorOpen: false,
      libDetail: null,
      libraryError: "",
      tick: current.tick + 1,
    }));
  } catch (error) {
    setState({ mcpBusy: false, mcpError: errorMessage(error) });
  }
}
