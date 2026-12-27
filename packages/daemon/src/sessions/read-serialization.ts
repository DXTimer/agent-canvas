import type { SessionRecord } from "@agent-canvas/shared";
import { runtimeObservationReadState } from "@agent-canvas/shared";

/** Apply only at the browser/CLI HTTP boundary. Store rows and signed peer
 * responses retain the complete checkpoint for recovery and relocation. */
export function sessionReadJsonReplacer(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const session = value as SessionRecord;
  if (
    typeof session.id !== "string" ||
    typeof session.hostId !== "string" ||
    typeof session.contextId !== "string" ||
    !session.runtimeAdapter ||
    !session.runtimeState
  )
    return value;
  return { ...session, runtimeState: runtimeObservationReadState(session.runtimeState) };
}
