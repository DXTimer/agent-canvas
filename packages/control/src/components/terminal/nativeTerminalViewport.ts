import { terminalWebSocketUrl } from "../../data/terminal";
import { createTerminalSocketLink } from "./terminalSocketLink";

export type NativeViewport = {
  cols: number;
  rows: number;
  visible: boolean;
  focused: boolean;
};

/** Geometry-only lease. The actual screen/input stay in Ghostty's rmux client. */
export function createNativeTerminalViewport(sessionId: string, onReady: (ready: boolean) => void) {
  let disposed = false;
  let ready = false;
  let latest: NativeViewport | undefined;
  const send = () => {
    if (ready && latest)
      link.send(JSON.stringify({ type: "resize", outputGeometry: true, ...latest }));
  };
  const link = createTerminalSocketLink({
    open: () => new WebSocket(`${terminalWebSocketUrl(sessionId)}?viewer=native`),
    requireOutput: true,
    onOpen: () => {},
    onMessage: (data) => {
      if (typeof data !== "string") return;
      try {
        if (JSON.parse(data).type !== "native-ready") return;
      } catch {
        return;
      }
      ready = true;
      send();
      onReady(true);
    },
    shouldReconnect: () => !disposed,
    onAbandon: () => {},
  });
  const unsubscribe = link.subscribe((state) => {
    if (state === "open") return;
    ready = false;
    onReady(false);
  });
  return {
    update(viewport: NativeViewport) {
      const { cols, rows, visible, focused } = viewport;
      latest = { cols, rows, visible, focused };
      send();
    },
    dispose() {
      disposed = true;
      unsubscribe();
      link.dispose();
    },
  };
}
