/* eslint-disable @typescript-eslint/no-explicit-any */

export function buildForkDialogModel(controller: any, state: any) {
  const forkParentRecord = controller.store.snapshot.sessions.find(
    (session: any) => session.id === state.forkSessionId,
  );
  const forkParentContext = controller.store.snapshot.contexts.find(
    (context: any) => context.id === forkParentRecord?.contextId,
  );
  const forkParentHost = controller.store.snapshot.hosts.find(
    (host: any) => host.id === forkParentRecord?.hostId,
  );
  const forkCanSubmit = Boolean(forkParentRecord?.adapterSessionId) && !state.forkBusy;

  return {
    forkOpen: Boolean(state.forkSessionId),
    fork: {
      title: forkParentRecord?.title ?? "Session",
      adapter: forkParentRecord?.runtimeAdapter ?? "",
      host: forkParentHost?.name ?? forkParentRecord?.hostId ?? "",
      context: forkParentContext?.label ?? forkParentContext?.path ?? "",
      adapterSessionId: forkParentRecord?.adapterSessionId ?? "",
      prompt: state.forkPrompt,
      busy: state.forkBusy,
      error: state.forkError,
      canSubmit: forkCanSubmit,
      submitCursor: forkCanSubmit ? "pointer" : "not-allowed",
      submitOpacity: forkCanSubmit ? "1" : ".5",
      disabledReason: forkParentRecord?.adapterSessionId ? "" : "waiting for native session id",
      onPrompt: (e: any) => controller.setState({ forkPrompt: e.target.value, forkError: "" }),
      onPromptValue: (value: string) => controller.setState({ forkPrompt: value, forkError: "" }),
      onClose: () => controller.closeForkDialog(),
      onSubmit: () => controller.submitForkSession(),
    },
  };
}
