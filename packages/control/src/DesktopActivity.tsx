import { Activity, useEffect, useSyncExternalStore, type ReactNode } from "react";
import {
  desktopActivityVisible,
  installDesktopActivity,
  subscribeDesktopActivity,
} from "./desktop-activity";

/** Preserve drafts and UI state while cleaning up hidden subscriptions/effects. */
export function DesktopActivity({ children }: { children: ReactNode }) {
  const visible = useSyncExternalStore(
    subscribeDesktopActivity,
    desktopActivityVisible,
    () => true,
  );
  useEffect(installDesktopActivity, []);
  return <Activity mode={visible ? "visible" : "hidden"}>{children}</Activity>;
}
