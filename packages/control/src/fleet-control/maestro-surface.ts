import { useEffect, useRef } from "react";

/** A task the conversation can point the rail's details drawer or the composer at. */
export type MaestroWorkReference = { taskId: string; title: string };

const INSPECT = "agent-canvas:maestro-inspect-work";
const FOLLOW_UP = "agent-canvas:maestro-follow-up";

/** Open the Maestro home's details drawer for a work id (`session:…`, `launch:…`). */
export function inspectWorkItem(id: string) {
  window.dispatchEvent(new CustomEvent(INSPECT, { detail: id }));
}

/** Point the Maestro composer at selected work. */
export function followUpMaestroWork(task: MaestroWorkReference) {
  window.dispatchEvent(new CustomEvent(FOLLOW_UP, { detail: task }));
}

function useWindowEvent<T>(name: string, handler: (detail: T) => void) {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    const receive = (event: Event) => latest.current((event as CustomEvent<T>).detail);
    window.addEventListener(name, receive);
    return () => window.removeEventListener(name, receive);
  }, [name]);
}

export function useWorkInspectRequests(handler: (id: string) => void) {
  useWindowEvent(INSPECT, handler);
}

export function useWorkFollowUpRequests(handler: (task: MaestroWorkReference) => void) {
  useWindowEvent(FOLLOW_UP, handler);
}

/**
 * Navigate to a session without reloading: the workspace follows history
 * changes through its popstate handler.
 */
export function openSessionInWorkspace(sessionId: string) {
  const url = new URL(window.location.href);
  for (const key of [...url.searchParams.keys()])
    if (key !== "canvasId") url.searchParams.delete(key);
  url.searchParams.set("view", "sessions");
  url.searchParams.set("sessionId", sessionId);
  window.history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/** Go to Root and open a work item's details drawer. */
export function openWorkInWorkspace(workId: string) {
  const url = new URL(window.location.href);
  for (const key of [...url.searchParams.keys()])
    if (key !== "canvasId") url.searchParams.delete(key);
  url.searchParams.set("view", "root");
  window.history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
  // The Root page mounts on the next render; ask its drawer once it listens.
  let attempts = 0;
  const ask = () => {
    if (document.querySelector("[data-root-home]") || attempts++ > 20) inspectWorkItem(workId);
    else requestAnimationFrame(ask);
  };
  requestAnimationFrame(ask);
}
