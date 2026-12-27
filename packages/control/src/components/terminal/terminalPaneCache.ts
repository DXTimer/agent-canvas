import * as api from "../../data/client";
import { openTerminalSocket } from "../../data/terminal";
import { createTerminalAckTracker } from "./terminalFlowControl";
import {
  createTerminalSocketLink,
  type LinkState,
  type TerminalSocketLink,
} from "./terminalSocketLink";
import { requestsSessionListFocus } from "./terminalFocus";
import { repairTerminalOutput } from "./terminalOutput";
import { decodeTerminalOutputFrame } from "./terminalOutputFrame";
import { TerminalPaneRegistry } from "./terminalPaneRegistry";
import { GhosttyTerminalSurface } from "./ghostty/surface";
import { ghosttyTheme } from "./ghostty/appearance";
import {
  TERMINAL_ZOOM_STEP,
  type TerminalColorScheme,
  terminalFontSize,
} from "./terminalAppearance";

/**
 * Engine and scrollback survive React unmounts. Only a visible viewer keeps a
 * WebSocket; returning to a cached pane resyncs from the live PTY. Keep this
 * module behind SessionTerminalPaneLazy so Ghostty's browser adapter, WASM and
 * symbol font load on first terminal use.
 */
const MAX_CACHED_PANES = 3;

export type PaneZoomActions = {
  zoom: number;
  setZoom: (zoom: number) => void;
  resetZoom: () => void;
};
export type PaneHandlers = {
  onRequestSessionListFocus?: () => void;
  zoomActions: PaneZoomActions;
};
export type TerminalEngineState =
  | { status: "loading" | "ready" }
  | { status: "error"; message: string };
export type TerminalPaneEntry = {
  readonly sessionId: string;
  readonly live: boolean;
  readonly container: HTMLDivElement;
  readonly terminal: GhosttyTerminalSurface | undefined;
  scheduleResize: () => void;
  setHandlers: (handlers: PaneHandlers) => void;
  setColorScheme: (scheme: TerminalColorScheme) => void;
  setZoom: (zoom: number) => void;
  attachRenderer: () => void;
  detachRenderer: () => void;
  focus: () => void;
  subscribeConnection: (listener: (state: LinkState) => void) => () => void;
  connectionState: () => LinkState;
  subscribeEngine: (listener: (state: TerminalEngineState) => void) => () => void;
  engineState: () => TerminalEngineState;
  retry: () => void;
  dispose: () => void;
};
type InternalEntry = TerminalPaneEntry & { mounted: boolean; disposed: boolean };
const cache = new TerminalPaneRegistry<InternalEntry>(MAX_CACHED_PANES);
function cacheKey(sessionId: string, hostId: string | undefined) {
  return `${hostId ?? "local"}:${sessionId}`;
}

function createEntry(options: {
  sessionId: string;
  hostId?: string;
  live: boolean;
  colorScheme: TerminalColorScheme;
  zoom: number;
  handlers: PaneHandlers;
}): InternalEntry {
  const { sessionId, hostId, live } = options;
  const container = document.createElement("div");
  container.className = "session-terminal-engine-surface-astryx";
  container.dataset.terminalEngine = "ghostty";
  const encoder = new TextEncoder();
  let terminal: GhosttyTerminalSurface | undefined;
  let ackTracker: ReturnType<typeof createTerminalAckTracker> | undefined;
  let link: TerminalSocketLink | undefined;
  let unsubscribeLink: (() => void) | undefined;
  let handlers = options.handlers;
  let colorScheme = options.colorScheme;
  let zoom = options.zoom;
  let disposed = false;
  let visible = false;
  let focusRequested = false;
  let resizeTimer: number | undefined;
  let lastSentSize = "";
  let engine: TerminalEngineState = { status: "loading" };
  const engineListeners = new Set<(state: TerminalEngineState) => void>();
  const connectionListeners = new Set<(state: LinkState) => void>();
  const updateEngine = (state: TerminalEngineState) => {
    engine = state;
    for (const listener of engineListeners) listener(state);
  };
  const sendInput = (data: string) => {
    if (live && !disposed) {
      // Focus can arrive in the same turn as a keystroke. Publish the current
      // pending viewport before input, but leave ordinary keystrokes free of
      // layout reads. ResizeObserver and focus/visibility changes schedule it.
      if (resizeTimer !== undefined) resize();
      link?.send(encoder.encode(data));
    }
  };

  const beforeKey = (event: KeyboardEvent) => {
    if (requestsSessionListFocus(event)) {
      event.preventDefault();
      event.stopPropagation();
      if (event.type === "keydown") handlers.onRequestSessionListFocus?.();
      return false;
    }
    const zoomModifier = (event.metaKey || event.ctrlKey) && !event.altKey;
    const zoomIn = event.key === "+" || event.key === "=" || event.key === "Add";
    const zoomOut = event.key === "-" || event.key === "_" || event.key === "Subtract";
    const zoomReset = event.key === "0";
    if (zoomModifier && (zoomIn || zoomOut || zoomReset)) {
      if (event.type === "keydown") {
        const actions = handlers.zoomActions;
        if (zoomReset) actions.resetZoom();
        else actions.setZoom(actions.zoom + (zoomIn ? TERMINAL_ZOOM_STEP : -TERMINAL_ZOOM_STEP));
      }
      return false;
    }
    // Preserve Canvas's explicit Shift+Enter newline in native agent CLIs.
    const isShiftEnter =
      event.key === "Enter" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
    if (!isShiftEnter) return true;
    if (event.type === "keydown") sendInput("\x1b[13;2u");
    return false;
  };

  const resize = () => {
    if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
    resizeTimer = undefined;
    if (disposed || !terminal) return;
    const shown =
      visible &&
      document.visibilityState !== "hidden" &&
      container.clientWidth > 0 &&
      container.clientHeight > 0;
    if (shown && !terminal.fit()) return;
    // Hidden panes keep parsing output, but release ownership of the PTY size.
    // A pane first opened hidden may not have a fitted grid yet.
    const { cols, rows } = terminal.fittedSize;
    const fitted = cols >= 2 && rows >= 1 ? { cols, rows } : { cols: 120, rows: 36 };
    const message = JSON.stringify({
      type: "resize",
      ...fitted,
      outputGeometry: true,
      visible: shown,
      focused: shown && document.hasFocus(),
    });
    if (message !== lastSentSize && link?.send(message)) lastSentSize = message;
  };
  const scheduleResize = () => {
    if (resizeTimer !== undefined || disposed) return;
    // A hidden browser tab still needs to prime its daemon snapshot.
    resizeTimer = window.setTimeout(resize, 0);
  };
  window.addEventListener("focus", scheduleResize);
  window.addEventListener("blur", scheduleResize);
  document.addEventListener("visibilitychange", scheduleResize);

  // Serialize Blob conversion with later frames and bind every write to its
  // connection. A late old frame must neither paint nor acknowledge a new link.
  let writes = Promise.resolve();
  const writeData = (data: MessageEvent["data"]) => {
    const tracker = ackTracker;
    writes = writes
      .then(async () => {
        if (disposed || tracker !== ackTracker || !terminal) return;
        const output = data instanceof Blob ? await data.arrayBuffer() : data;
        if (disposed || tracker !== ackTracker) return;
        if (typeof output === "string") {
          terminal.write(output);
          tracker?.onParsed(output.length);
        } else if (output instanceof ArrayBuffer && output.byteLength > 0) {
          const frame = decodeTerminalOutputFrame(output);
          terminal.setServerSize(frame.cols, frame.rows);
          terminal.write(frame.data);
          tracker?.onParsed(frame.data.length);
        }
        // Ghostty's write parses synchronously. Credit only parsed output, never
        // empty keepalives or bytes waiting on the WASM/font download.
      })
      .catch(fail);
  };

  const connectViewer = () => {
    if (!live || disposed || !visible || engine.status !== "ready" || !terminal || link) return;
    link = createTerminalSocketLink({
      open: () => openTerminalSocket(sessionId, hostId),
      requireOutput: true,
      onOpen: (socket) => {
        socket.binaryType = "arraybuffer";
        ackTracker?.dispose();
        ackTracker = createTerminalAckTracker(socket);
        lastSentSize = "";
        scheduleResize();
      },
      onMessage: writeData,
      shouldReconnect: () => entry.mounted && visible && !disposed,
      onAbandon: () => cache.forget(cacheKey(sessionId, hostId)),
    });
    unsubscribeLink = link.subscribe((state) => {
      for (const listener of connectionListeners) listener(state);
    });
  };
  const disconnectViewer = () => {
    unsubscribeLink?.();
    unsubscribeLink = undefined;
    ackTracker?.dispose();
    ackTracker = undefined;
    link?.dispose();
    link = undefined;
  };

  function fail(error: unknown) {
    if (disposed) return;
    disconnectViewer();
    terminal?.dispose();
    terminal = undefined;
    container.replaceChildren();
    updateEngine({ status: "error", message: String(error) });
  }

  async function initialize() {
    updateEngine({ status: "loading" });
    try {
      const surface = await GhosttyTerminalSurface.create(container, {
        theme: ghosttyTheme(colorScheme),
        font: { size: terminalFontSize(zoom) },
        get visible() {
          return visible;
        },
        onData: sendInput,
        onResize: scheduleResize,
        beforeKey,
        onSelectionChange: () => {},
        onLinkActivate: (url) => {
          if (/^https?:\/\//i.test(url)) window.open(url, "_blank", "noopener,noreferrer");
        },
      });
      if (disposed) {
        surface.dispose();
        return;
      }
      terminal = surface;
      // Preferences and focus may have changed during asynchronous startup.
      terminal.input.readOnly = !live;
      terminal.setTheme(ghosttyTheme(colorScheme));
      await terminal.setFont({ size: terminalFontSize(zoom) });
      if (disposed) return;
      if (!live) {
        try {
          const log = await api.terminalLog(sessionId);
          // Archived logs contain every historical TUI redraw. Reconstruct the
          // final screen once instead of painting each synchronized frame.
          if (!disposed && log) terminal.resetAndWrite(log);
        } catch (error) {
          if (!disposed)
            terminal.write(repairTerminalOutput(`terminal log unavailable: ${String(error)}\r\n`));
        }
      }
      if (disposed) return;
      updateEngine({ status: "ready" });
      connectViewer();
      scheduleResize();
      if (focusRequested) entry.focus();
    } catch (error) {
      fail(error);
    }
  }

  const entry: InternalEntry = {
    sessionId,
    live,
    container,
    get terminal() {
      return terminal;
    },
    mounted: false,
    disposed: false,
    scheduleResize,
    setHandlers(next) {
      handlers = next;
    },
    setColorScheme(scheme) {
      if (scheme === colorScheme) return;
      colorScheme = scheme;
      terminal?.setTheme(ghosttyTheme(scheme));
    },
    setZoom(next) {
      if (next === zoom) return;
      zoom = next;
      void terminal
        ?.setFont({ size: terminalFontSize(zoom) })
        .then(scheduleResize)
        .catch(fail);
    },
    attachRenderer() {
      visible = true;
      terminal?.setVisible(true);
      connectViewer();
      scheduleResize();
    },
    detachRenderer() {
      visible = false;
      focusRequested = false;
      terminal?.setVisible(false);
      resize();
      disconnectViewer();
    },
    focus() {
      if (!live || disposed) return;
      focusRequested = true;
      terminal?.focus();
    },
    subscribeConnection(listener) {
      connectionListeners.add(listener);
      return () => {
        connectionListeners.delete(listener);
      };
    },
    connectionState: () => link?.state() ?? (live ? "connecting" : "open"),
    subscribeEngine(listener) {
      engineListeners.add(listener);
      return () => {
        engineListeners.delete(listener);
      };
    },
    engineState: () => engine,
    retry() {
      if (!disposed && engine.status === "error") void initialize();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      entry.disposed = true;
      if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
      window.removeEventListener("focus", scheduleResize);
      window.removeEventListener("blur", scheduleResize);
      document.removeEventListener("visibilitychange", scheduleResize);
      disconnectViewer();
      terminal?.dispose();
      engineListeners.clear();
      connectionListeners.clear();
      container.remove();
    },
  };
  void initialize();
  return entry;
}

/** Read without acquiring: React needs the cached status before measuring its host. */
export function cachedTerminalPaneState(options: {
  sessionId: string;
  hostId?: string;
  live: boolean;
}): { engine: TerminalEngineState; connection: LinkState } {
  const entry = options.live ? cache.peek(cacheKey(options.sessionId, options.hostId)) : undefined;
  return {
    engine: entry?.engineState() ?? { status: "loading" },
    connection: entry?.connectionState() ?? "open",
  };
}

export function acquireTerminalPane(options: {
  sessionId: string;
  hostId?: string;
  live: boolean;
  colorScheme: TerminalColorScheme;
  zoom: number;
  handlers: PaneHandlers;
}): TerminalPaneEntry {
  if (!options.live) return createEntry(options);
  const entry = cache.acquire(cacheKey(options.sessionId, options.hostId), () =>
    createEntry(options),
  );
  entry.setHandlers(options.handlers);
  entry.setColorScheme(options.colorScheme);
  entry.setZoom(options.zoom);
  return entry;
}

export function releaseTerminalPane(entry: TerminalPaneEntry, hostId?: string) {
  const internal = entry as InternalEntry;
  if (!internal.live) {
    internal.mounted = false;
    internal.dispose();
    return;
  }
  cache.release(cacheKey(entry.sessionId, hostId));
}

/** Drop only browser state; the rmux session continues running. */
export function resetTerminalPaneCache() {
  cache.clear();
}
export const TERMINAL_PANE_CACHE_LIMIT = MAX_CACHED_PANES;
