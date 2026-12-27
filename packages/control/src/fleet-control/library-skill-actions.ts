import * as api from "../data/client";
import type { Harness, LibMachine, Skill } from "../data/library";
import type { State } from "./types";
import { promoteSkillVersion, pullSkillUpdate } from "./library-local-mutations";

type StateUpdate = Partial<State> | ((state: State) => Partial<State>);
type SetControlState = (update: StateUpdate) => void;

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function setLibraryUpdated(setState: SetControlState) {
  setState((state) => ({ tick: state.tick + 1, libraryError: "" }));
}

export async function syncLibrarySkillAction({
  id,
  version,
  skills,
  libNodes,
  libMachines,
  setState,
  applyLibrary,
  bump,
}: {
  id: string;
  version: string | null;
  skills: Skill[];
  libNodes: string[];
  libMachines: LibMachine[];
  setState: SetControlState;
  applyLibrary: (library: Awaited<ReturnType<typeof api.syncLibrarySkill>>["library"]) => void;
  bump: () => void;
}) {
  void id;
  void version;
  void skills;
  void libNodes;
  void libMachines;
  void applyLibrary;
  void bump;
  setState({
    libraryError:
      "Open the skill and use More → Make available on a host, so you choose where it goes.",
  });
}

export async function installLibrarySkillOnNodeAction({
  id,
  node,
  version,
  skills,
  setState,
  applyLibrary,
  bump,
}: {
  id: string;
  node: string;
  version: string | null;
  skills: Skill[];
  setState: SetControlState;
  applyLibrary: (library: Awaited<ReturnType<typeof api.syncLibrarySkill>>["library"]) => void;
  bump: () => void;
}) {
  void id;
  void node;
  void version;
  void skills;
  void applyLibrary;
  void bump;
  setState({
    libraryError:
      "Open the skill and use More → Make available on a host, so you choose the agent and where.",
  });
}

export async function makeLibrarySkillAvailableAction({
  skillId,
  request,
  setState,
  applyLibrary,
}: {
  skillId: string;
  request: Parameters<typeof api.syncLibrarySkill>[1];
  setState: SetControlState;
  applyLibrary: (library: Awaited<ReturnType<typeof api.syncLibrarySkill>>["library"]) => void;
}) {
  setState({ skillInstallBusy: true, skillInstallError: "", libraryError: "" });
  try {
    const response = await api.syncLibrarySkill(skillId, request);
    applyLibrary(response.library);
    setState((state) => ({
      tick: state.tick + 1,
      skillInstallBusy: false,
      skillInstallOpen: false,
      skillInstallError: "",
    }));
  } catch (error) {
    setState({
      skillInstallBusy: false,
      skillInstallError: errorMessage(error),
    });
  }
}

export async function importLibrarySkillAction({
  skillId,
  sourceVariantId,
  replace,
  removeSource,
  setState,
  applyLibrary,
}: {
  skillId: string;
  sourceVariantId: string;
  replace: boolean;
  removeSource: boolean;
  setState: SetControlState;
  applyLibrary: (library: Awaited<ReturnType<typeof api.importLibrarySkill>>["library"]) => void;
}) {
  setState({ skillImportBusy: true, skillImportError: "", libraryError: "" });
  try {
    const response = await api.importLibrarySkill(skillId, {
      sourceVariantId,
      replace,
      removeSource,
    });
    applyLibrary(response.library);
    setState((state) => ({
      tick: state.tick + 1,
      skillImportBusy: false,
      skillImportOpen: false,
      skillImportReplace: false,
      skillImportRemoveSource: false,
      skillImportError: "",
    }));
  } catch (error) {
    setState({ skillImportBusy: false, skillImportError: errorMessage(error) });
  }
}

export function pullLibrarySkillUpdateAction({
  id,
  skills,
  bump,
}: {
  id: string;
  skills: Skill[];
  bump: () => void;
}) {
  const skill = skills.find((item) => item.id === id);
  if (!skill || !skill.update) return;
  pullSkillUpdate(skill);
  bump();
}

export async function translateLibrarySkillAction({
  id,
  harness,
  sourceVariantId,
  setState,
  applyLibrary,
}: {
  id: string;
  harness: Harness;
  sourceVariantId?: string;
  setState: SetControlState;
  applyLibrary: (library: Awaited<ReturnType<typeof api.translateLibrarySkill>>["library"]) => void;
}) {
  try {
    const response = await api.translateLibrarySkill(id, { harness, sourceVariantId });
    applyLibrary(response.library);
    setLibraryUpdated(setState);
  } catch (error) {
    setState({ libraryError: errorMessage(error) });
  }
}

export async function promoteLibrarySkillTranslationAction({
  id,
  setState,
  applyLibrary,
}: {
  id: string;
  setState: SetControlState;
  applyLibrary: (
    library: Awaited<ReturnType<typeof api.promoteLibrarySkillTranslation>>["library"],
  ) => void;
}) {
  try {
    const response = await api.promoteLibrarySkillTranslation(id);
    applyLibrary(response.library);
    setLibraryUpdated(setState);
  } catch (error) {
    setState({ libraryError: errorMessage(error) });
  }
}

export async function syncLibrarySkillTranslationLinkAction({
  id,
  setState,
  applyLibrary,
}: {
  id: string;
  setState: SetControlState;
  applyLibrary: (
    library: Awaited<ReturnType<typeof api.syncLibrarySkillTranslationLink>>["library"],
  ) => void;
}) {
  try {
    const response = await api.syncLibrarySkillTranslationLink(id);
    applyLibrary(response.library);
    setLibraryUpdated(setState);
  } catch (error) {
    setState({ libraryError: errorMessage(error) });
  }
}

export function promoteLibrarySkillVersionAction({
  id,
  version,
  skills,
  setState,
}: {
  id: string;
  version: string;
  skills: Skill[];
  setState: SetControlState;
}) {
  const skill = skills.find((item) => item.id === id);
  if (!skill) return;
  promoteSkillVersion(skill, version);
  setState({ libVersion: null });
}
