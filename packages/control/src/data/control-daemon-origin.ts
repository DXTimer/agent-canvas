import { isBrowserPilot } from "../deployment/browser-access";
export function controlDaemonOrigin() {
  if (isBrowserPilot()) return window.location.origin;
  const configured = import.meta.env.VITE_AGENT_CANVAS_DAEMON_ORIGIN as string | undefined;
  if (configured) return configured.replace(/\/$/, "");
  return `${window.location.protocol}//${window.location.hostname}:${
    import.meta.env.VITE_AGENT_CANVAS_DAEMON_PORT ?? "43187"
  }`;
}
