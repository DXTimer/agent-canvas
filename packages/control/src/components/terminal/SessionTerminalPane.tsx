import React from "react";
import { Minus, Plus, RotateCcw } from "lucide-react";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { StatusNotice } from "../../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { Text } from "@astryxdesign/core/Text";
import { useTheme } from "@astryxdesign/core/theme";
import {
  MAX_TERMINAL_ZOOM,
  MIN_TERMINAL_ZOOM,
  TERMINAL_ZOOM_STEP,
  terminalTheme,
  useSessionTerminalZoom,
} from "./terminalAppearance";
import {
  type TerminalPaneEntry,
  type TerminalEngineState,
  acquireTerminalPane,
  cachedTerminalPaneState,
  releaseTerminalPane,
} from "./terminalPaneCache";
import type { LinkState } from "./terminalSocketLink";

/**
 * A mount point for a terminal, not its owner.
 *
 * The Ghostty instance and its scrollback live in
 * `terminalPaneCache` and outlive this component, so switching away from a live
 * session and back adopts the same warm engine and resyncs its live screen.
 * This component supplies the host element, keeps the entry's zoom/theme/handlers
 * current, and pauses painting while off screen.
 */
export function SessionTerminalPane({
  sessionId,
  hostId,
  live,
  layoutSignal,
  autoFocus = false,
  onTerminalFocus,
  onRequestSessionListFocus,
}: {
  sessionId: string;
  hostId?: string;
  live: boolean;
  layoutSignal?: string | number | boolean;
  autoFocus?: boolean;
  onTerminalFocus?: () => void;
  onRequestSessionListFocus?: () => void;
}) {
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const entryRef = React.useRef<TerminalPaneEntry | null>(null);
  const { zoom, isOverride, setZoom, resetZoom } = useSessionTerminalZoom(sessionId);
  const { mode: colorScheme } = useTheme();
  const theme = terminalTheme(colorScheme);
  // Flashing a loading row above a warm terminal shrinks its PTY by one row
  // before restoring it, forcing two TUI redraws. Seed before the first fit.
  const [connection, setConnection] = React.useState<LinkState>(
    () => cachedTerminalPaneState({ sessionId, hostId, live }).connection,
  );
  const [engine, setEngine] = React.useState<TerminalEngineState>(
    () => cachedTerminalPaneState({ sessionId, hostId, live }).engine,
  );

  // The entry outlives this component, so it reads callbacks through a box that
  // every render refreshes rather than closing over one render's values.
  const handlersRef = React.useRef({
    onRequestSessionListFocus,
    zoomActions: { zoom, setZoom, resetZoom },
  });
  handlersRef.current = { onRequestSessionListFocus, zoomActions: { zoom, setZoom, resetZoom } };
  const colorSchemeRef = React.useRef(colorScheme);
  colorSchemeRef.current = colorScheme;
  const zoomRef = React.useRef(zoom);
  zoomRef.current = zoom;

  const focusTerminal = React.useCallback(() => {
    entryRef.current?.focus();
  }, []);

  React.useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;

    const entry = acquireTerminalPane({
      sessionId,
      hostId,
      live,
      colorScheme: colorSchemeRef.current,
      zoom: zoomRef.current,
      handlers: handlersRef.current,
    });
    entryRef.current = entry;
    host.appendChild(entry.container);
    entry.attachRenderer();
    entry.scheduleResize();

    // A pane adopted from the cache may already be mid-reconnect, so seed from
    // the entry rather than waiting for the next transition.
    setConnection(entry.connectionState());
    const unsubscribe = entry.subscribeConnection(setConnection);
    setEngine(entry.engineState());
    const unsubscribeEngine = entry.subscribeEngine(setEngine);

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(() => entry.scheduleResize());
    resizeObserver?.observe(host);
    const onWindowResize = () => entry.scheduleResize();
    window.addEventListener("resize", onWindowResize);

    return () => {
      unsubscribe();
      unsubscribeEngine();
      resizeObserver?.disconnect();
      window.removeEventListener("resize", onWindowResize);
      entry.detachRenderer();
      if (entry.container.parentNode === host) host.removeChild(entry.container);
      if (entryRef.current === entry) entryRef.current = null;
      releaseTerminalPane(entry, hostId);
    };
  }, [hostId, live, sessionId]);

  React.useEffect(() => {
    if (!autoFocus) return undefined;
    const timer = window.setTimeout(focusTerminal, 0);
    return () => window.clearTimeout(timer);
  }, [autoFocus, focusTerminal, hostId, live, sessionId]);

  React.useEffect(() => {
    entryRef.current?.setHandlers(handlersRef.current);
  });

  React.useEffect(() => {
    entryRef.current?.setZoom(zoom);
  }, [zoom]);

  React.useEffect(() => {
    entryRef.current?.setColorScheme(colorScheme);
  }, [colorScheme]);

  React.useEffect(() => {
    const entry = entryRef.current;
    if (!entry) return undefined;
    // Astryx swaps the sessions sidepanel in one React commit, and revealing a
    // hidden pane changes its box without a ResizeObserver tick the engine can
    // trust. Refit immediately and again once layout has settled.
    const timers = [0, 60, 180].map((delay) =>
      window.setTimeout(() => entry.scheduleResize(), delay),
    );
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [layoutSignal]);

  return (
    <VStack
      className="session-terminal-pane-astryx"
      data-terminal-color-scheme={colorScheme}
      style={
        {
          "--terminal-background": theme.background,
          "--terminal-scrollbar": theme.scrollbar,
          "--terminal-scrollbar-hover": theme.scrollbarHover,
        } as React.CSSProperties
      }
      gap={0}
    >
      {engine.status === "loading" && (
        <StatusNotice
          source={`Terminal · ${sessionId}`}
          status="info"
          title="Loading terminal…"
          retainInHistory={false}
        />
      )}
      {engine.status === "error" && (
        <StatusNotice
          source={`Terminal · ${sessionId}`}
          retainInHistory={false}
          status="error"
          title="Terminal could not load"
          description="Retry to reconnect to this session."
          endContent={
            <Button label="Retry terminal" size="sm" onClick={() => entryRef.current?.retry()} />
          }
        />
      )}
      {live && engine.status === "ready" && connection !== "open" && (
        // Deliberately not a queue: replaying a buffered "y⏎" into a prompt that
        // has moved on is worse than dropping it. Say so instead.
        <StatusNotice
          source={`Terminal · ${sessionId}`}
          retainInHistory={false}
          status={connection === "connecting" ? "info" : "warning"}
          title={connection === "connecting" ? "Connecting terminal" : "Terminal disconnected"}
          description="Waiting for the terminal… keystrokes are not being sent."
        />
      )}
      <StackItem
        size="fill"
        className="session-terminal-engine-astryx"
        ref={hostRef}
        tabIndex={live ? 0 : -1}
        onFocus={() => {
          onTerminalFocus?.();
          focusTerminal();
        }}
        onMouseDown={() => {
          onTerminalFocus?.();
          focusTerminal();
        }}
        onClick={() => {
          onTerminalFocus?.();
          focusTerminal();
        }}
      />
      {engine.status === "ready" && connection !== "reconnecting" && (
        <HStack
          role="group"
          aria-label="Terminal display controls"
          className="terminal-zoom-controls-astryx"
          data-testid="terminal-zoom-controls"
          gap={0.5}
          padding={0.5}
          vAlign="center"
        >
          <Text className="terminal-zoom-hint-astryx" type="supporting" color="secondary">
            ⇧esc list
          </Text>
          <TerminalZoomButton
            label="Zoom terminal out"
            disabled={zoom <= MIN_TERMINAL_ZOOM}
            icon={Minus}
            onClick={() => setZoom(zoom - TERMINAL_ZOOM_STEP)}
          />
          <Tooltip
            content={isOverride ? "Custom zoom for this session" : "Configured default zoom"}
          >
            <Text
              aria-live="polite"
              className="terminal-zoom-value-astryx"
              color={isOverride ? "accent" : "secondary"}
              hasTabularNumbers
              type="supporting"
            >
              {zoom}%
            </Text>
          </Tooltip>
          <TerminalZoomButton
            label="Zoom terminal in"
            disabled={zoom >= MAX_TERMINAL_ZOOM}
            icon={Plus}
            onClick={() => setZoom(zoom + TERMINAL_ZOOM_STEP)}
          />
          <TerminalZoomButton
            label="Use default terminal zoom"
            disabled={!isOverride}
            icon={RotateCcw}
            onClick={resetZoom}
          />
        </HStack>
      )}
    </VStack>
  );
}

function TerminalZoomButton({
  disabled = false,
  icon,
  label,
  onClick,
}: {
  disabled?: boolean;
  icon: typeof Minus;
  label: string;
  onClick: () => void;
}) {
  return (
    <IconButton
      icon={<Icon icon={icon} size="sm" />}
      isDisabled={disabled}
      label={label}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      size="sm"
      tooltip={label}
      variant="ghost"
    />
  );
}

// Default export so `SessionTerminalPaneLazy` can `React.lazy` this module.
// Import the pane through that wrapper, never directly — see its comment.
export default SessionTerminalPane;
