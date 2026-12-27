import { useCallback, useState } from "react";
import {
  claudeProfileKey,
  type ClaudeProfileSnapshot,
  type ProviderInstanceRecord,
} from "@agent-canvas/shared";

/** UI catalog scope only; the daemon owns canonical runtime revisions. */
export function useClaudeProfileObservations(instances: ProviderInstanceRecord[]) {
  const key = JSON.stringify(instances.map((p) => [p.hostId, p.id, p.transport, p.config]));
  const [observed, setObserved] = useState<{
    key: string;
    snapshots: Record<string, ClaudeProfileSnapshot>;
  }>({ key, snapshots: {} });
  const observe = useCallback(
    (snapshot: ClaudeProfileSnapshot) => {
      setObserved((previous) => ({
        key,
        snapshots: {
          ...(previous.key === key ? previous.snapshots : {}),
          [claudeProfileKey(snapshot.profile)]: snapshot,
        },
      }));
    },
    [key],
  );
  // A new directory/config must not inherit a previous shared-login claim.
  return { snapshots: observed.key === key ? observed.snapshots : {}, observe };
}
