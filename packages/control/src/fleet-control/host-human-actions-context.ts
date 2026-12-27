import { createContext, useContext } from "react";
import type { HostHumanActions } from "@agent-canvas/shared";

/**
 * The host's pending human actions, provided by HostHumanActionsProvider.
 * Kept free of the data store so views that only read the count (Workflows,
 * Root's rail) do not pull the store into their bundles.
 */
export const HostActionsContext = createContext<{
  snapshot: HostHumanActions | null;
  error: string;
  refresh: () => Promise<void>;
}>({ snapshot: null, error: "", refresh: async () => {} });

export function useHostHumanActions() {
  const state = useContext(HostActionsContext);
  const label = state.error
    ? "Actions unavailable"
    : !state.snapshot
      ? "Loading actions"
      : state.snapshot.status === "incomplete"
        ? "Actions incomplete"
        : `${state.snapshot.count} ${state.snapshot.count === 1 ? "action" : "actions"} needed`;
  return {
    ...state,
    label,
    disabled: !!state.error || !state.snapshot || state.snapshot.status !== "complete",
  };
}
