import type { State } from "./types";

type TextInputChangeEvent = { target: { value: string } };
type StopPropagationEvent = { stopPropagation: () => void };
type StateUpdate = Partial<State> | ((state: State) => Partial<State>);

export function buildHostRegistrationDialogModel({
  state,
  setState,
  submitRegister,
  testRegister,
}: {
  state: State;
  setState: (update: StateUpdate) => void;
  submitRegister: () => void;
  testRegister: () => void;
}) {
  const editingLocalHost = !!state.editHostId && state.rIsLocalHost;
  const registerTitle = state.setupHostId
    ? "Set up machine"
    : state.updateHostId
      ? "Update daemon"
      : state.manualPairHostId
        ? "Manual pairing"
        : state.editHostId
          ? "Edit machine"
          : "Add machine";
  const registerSubtitle = state.setupHostId
    ? "bootstrap over SSH"
    : state.updateHostId
      ? "attended update"
      : state.manualPairHostId
        ? "pair daemon"
        : editingLocalHost
          ? "controller host"
          : state.editHostId
            ? "settings"
            : "fleet";
  const submitRegisterLabel = state.setupHostId
    ? state.registerBusy === "submit"
      ? "Setting up..."
      : "Run setup"
    : state.updateHostId
      ? state.registerBusy === "submit"
        ? "Updating..."
        : "Update now"
      : state.manualPairHostId
        ? state.registerBusy === "submit"
          ? "Pairing..."
          : "Pair machine"
        : state.editHostId
          ? state.registerBusy === "submit"
            ? "Saving..."
            : "Save changes"
          : state.registerBusy === "submit"
            ? "Adding..."
            : "Add machine";

  return {
    registerOpen: state.registerOpen,
    editHostId: state.editHostId,
    setupHostId: state.setupHostId,
    updateHostId: state.updateHostId,
    manualPairHostId: state.manualPairHostId,
    registerTitle,
    registerSubtitle,
    submitRegisterLabel,
    testRegisterLabel: state.registerBusy === "test" ? "Testing..." : "Test connection",
    registerBusy: state.registerBusy,
    registerTesting: state.registerBusy === "test",
    registerSubmitting: state.registerBusy === "submit",
    showRegisterAuth: !!state.setupHostId || !!state.updateHostId,
    showSetupFields: !!state.setupHostId || !!state.updateHostId,
    showPairingToken: !!state.manualPairHostId,
    editingLocalHost,
    // The controller host's address is the daemon's own bind address and its
    // reachability is not in question from inside it, so neither the address
    // field nor a connection test has anything to act on.
    showRegisterAddress: !editingLocalHost,
    showRegisterTest: !editingLocalHost,
    closeRegister: () =>
      setState({
        registerOpen: false,
        editHostId: "",
        setupHostId: "",
        updateHostId: "",
        manualPairHostId: "",
        rIsLocalHost: false,
        registerBusy: "",
      }),
    submitRegister,
    testRegister,
    setAuthKey: () => setState({ rAuth: "key", rSecretVisible: false }),
    setAuthPw: () => setState({ rAuth: "pw", rSecretVisible: false }),
    rAuth: state.rAuth,
    rAddress: state.rAddress,
    rSshPort: state.rSshPort,
    rDaemonPort: state.rDaemonPort,
    rInstallDir: state.rInstallDir,
    rUser: state.rUser,
    rSecret: state.rSecret,
    rSecretVisible: state.rSecretVisible,
    rPairingToken: state.rPairingToken,
    rApprovedRoots: state.rApprovedRoots,
    rAllowClaude: state.rAllowClaude,
    rAllowCodex: state.rAllowCodex,
    rAllowSourcePublic: state.rAllowSourcePublic,
    rAllowSourceInternal: state.rAllowSourceInternal,
    rAllowSourceConfidential: state.rAllowSourceConfidential,
    rAllowSourceRestricted: state.rAllowSourceRestricted,
    rTerminalPermission: state.rTerminalPermission,
    rReadOnly: state.rReadOnly,
    rTest: state.rTest,
    onRAddress: (event: TextInputChangeEvent) => setState({ rAddress: event.target.value }),
    onRAddressValue: (value: string) => setState({ rAddress: value }),
    onRSshPort: (event: TextInputChangeEvent) => setState({ rSshPort: event.target.value }),
    onRSshPortValue: (value: string) => setState({ rSshPort: value }),
    onRDaemonPort: (event: TextInputChangeEvent) => setState({ rDaemonPort: event.target.value }),
    onRDaemonPortValue: (value: string) => setState({ rDaemonPort: value }),
    onRInstallDir: (event: TextInputChangeEvent) => setState({ rInstallDir: event.target.value }),
    onRInstallDirValue: (value: string) => setState({ rInstallDir: value }),
    onRUser: (event: TextInputChangeEvent) => setState({ rUser: event.target.value }),
    onRUserValue: (value: string) => setState({ rUser: value }),
    onRSecret: (event: TextInputChangeEvent) => setState({ rSecret: event.target.value }),
    onRSecretValue: (value: string) => setState({ rSecret: value }),
    toggleRSecretVisible: () =>
      setState((current) => ({ rSecretVisible: !current.rSecretVisible })),
    onRPairingToken: (event: TextInputChangeEvent) =>
      setState({ rPairingToken: event.target.value }),
    onRPairingTokenValue: (value: string) => setState({ rPairingToken: value }),
    onRApprovedRoots: (event: TextInputChangeEvent) =>
      setState({ rApprovedRoots: event.target.value }),
    onRApprovedRootsValue: (value: string) => setState({ rApprovedRoots: value }),
    toggleRAllowClaude: () => setState((current) => ({ rAllowClaude: !current.rAllowClaude })),
    toggleRAllowCodex: () => setState((current) => ({ rAllowCodex: !current.rAllowCodex })),
    toggleRAllowSourcePublic: () =>
      setState((current) => ({ rAllowSourcePublic: !current.rAllowSourcePublic })),
    toggleRAllowSourceInternal: () =>
      setState((current) => ({ rAllowSourceInternal: !current.rAllowSourceInternal })),
    toggleRAllowSourceConfidential: () =>
      setState((current) => ({ rAllowSourceConfidential: !current.rAllowSourceConfidential })),
    toggleRAllowSourceRestricted: () =>
      setState((current) => ({ rAllowSourceRestricted: !current.rAllowSourceRestricted })),
    toggleRTerminalPermission: () =>
      setState((current) => ({ rTerminalPermission: !current.rTerminalPermission })),
    toggleRReadOnly: () => setState((current) => ({ rReadOnly: !current.rReadOnly })),
    authKeyBg: state.rAuth === "key" ? "rgba(68,147,248,.12)" : "#0d0d10",
    authKeyBd: state.rAuth === "key" ? "#2c4a72" : "#26262d",
    authKeyFg: state.rAuth === "key" ? "#9bc0f0" : "#9b9ba6",
    authPwBg: state.rAuth === "pw" ? "rgba(68,147,248,.12)" : "#0d0d10",
    authPwBd: state.rAuth === "pw" ? "#2c4a72" : "#26262d",
    authPwFg: state.rAuth === "pw" ? "#9bc0f0" : "#9b9ba6",
    authPlaceholder: state.rAuth === "key" ? "~/.ssh/id_ed25519  (or paste key)" : "••••••••••••",
    secretInputType: state.rAuth === "pw" && !state.rSecretVisible ? "password" : "text",
    showSecretToggle: state.rAuth === "pw",
    stop: (event: StopPropagationEvent) => event.stopPropagation(),
  };
}
