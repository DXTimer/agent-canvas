import type { State } from "./types";

type TextInputChangeEvent = { target: { value: string } };
type StateUpdate = Partial<State> | ((state: State) => Partial<State>);

export function buildAddProjectDialogModel({
  state,
  colors: C,
  addMachines,
  selectedCount,
  setState,
  submitAddProject,
}: {
  state: State;
  colors: Record<string, string>;
  addMachines: unknown[];
  selectedCount: number;
  setState: (update: StateUpdate) => void;
  submitAddProject: () => void;
}) {
  const projectName = state.apName || "project";
  return {
    openAddProject: () =>
      setState({
        addProjectOpen: true,
        apName: "",
        apRepo: "",
        apSrc: "git",
        apSel: {},
        apPaths: {},
        apBusy: false,
        apError: "",
      }),
    closeAddProject: () => {
      if (!state.apBusy) setState({ addProjectOpen: false });
    },
    submitAddProject: () => {
      if (!state.apBusy) submitAddProject();
    },
    addProjectOpen: state.addProjectOpen,
    apBusy: state.apBusy,
    apHasError: Boolean(state.apError),
    apName: state.apName,
    apRepo: state.apRepo,
    apSource: state.apSrc,
    onApName: (event: TextInputChangeEvent) =>
      !state.apBusy && setState({ apName: event.target.value, apError: "" }),
    onApNameValue: (value: string) => !state.apBusy && setState({ apName: value, apError: "" }),
    onApRepo: (event: TextInputChangeEvent) =>
      !state.apBusy && setState({ apRepo: event.target.value, apError: "" }),
    onApRepoValue: (value: string) => !state.apBusy && setState({ apRepo: value, apError: "" }),
    apNameOrProject: projectName,
    apSourceHeading: state.apSrc === "git" ? "REPOSITORY" : "FOLDER",
    apMachineHeading: state.apSrc === "git" ? "SET UP NOW ON" : "ALSO SET UP ON",
    apRepoPlaceholder:
      state.apSrc === "git" ? "github.com/acme/my-project" : "/Users/me/code/my-project",
    setSrcGit: () => !state.apBusy && setState({ apSrc: "git", apError: "" }),
    setSrcLocal: () => !state.apBusy && setState({ apSrc: "local", apError: "" }),
    srcGitBg: state.apSrc === "git" ? "rgba(68,147,248,.12)" : "#0d0d10",
    srcGitBd: state.apSrc === "git" ? "#2c4a72" : "#26262d",
    srcGitFg: state.apSrc === "git" ? "#9bc0f0" : "#9b9ba6",
    srcLocalBg: state.apSrc === "local" ? "rgba(68,147,248,.12)" : "#0d0d10",
    srcLocalBd: state.apSrc === "local" ? "#2c4a72" : "#26262d",
    srcLocalFg: state.apSrc === "local" ? "#9bc0f0" : "#9b9ba6",
    addMachines,
    apSelCount: selectedCount ? selectedCount + " selected" : "starting fresh",
    apSetupHint:
      state.apSrc === "git"
        ? "Choose machines to clone this repository onto now. Leave all unchecked to add it without creating a checkout yet."
        : "This folder will be linked on this machine. If it has a Git remote, you can also choose other machines to clone it onto now.",
    apFooterHint: state.apBusy
      ? "Adding project and refreshing fleet…"
      : state.apError
        ? state.apError
        : selectedCount
          ? "tracked on " + selectedCount + " machine" + (selectedCount === 1 ? "" : "s")
          : state.apSrc === "git"
            ? "repository will be added without a checkout"
            : "existing folder will be linked on this machine",
    apFooterColor: state.apBusy ? C.blue : state.apError ? C.red : "#54545d",
    apSubmitLabel: state.apBusy ? "Adding…" : "Add project",
  };
}
