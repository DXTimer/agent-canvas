import { useSyncExternalStore } from "react";
let focused = false;
const listeners = new Set<() => void>();
export function setVoiceFocus(value: boolean) {
  focused = value;
  for (const listener of listeners) listener();
}
export function useVoiceFocus() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => focused,
    () => false,
  );
}
