import React from "react";
import { StackItem, VStack } from "@astryxdesign/core/Stack";
import { Button } from "@astryxdesign/core/Button";
import { Text } from "@astryxdesign/core/Text";
import { StatusNotice } from "../../status/StatusCenter";
import { useTheme } from "@astryxdesign/core/theme";
import { terminalFontSize, useSessionTerminalZoom, TERMINAL_ZOOM_STEP } from "./terminalAppearance";
import { desktopInvoke, isDesktop, platform } from "../../platform";
import { createNativeTerminalViewport } from "./nativeTerminalViewport";

let nativeCapability: Promise<boolean> | undefined;
export function useNativeTerminalAvailable() {
  const [available, setAvailable] = React.useState<boolean | undefined>(() =>
    isDesktop() ? undefined : false,
  );
  React.useEffect(() => {
    if (!isDesktop()) return;
    nativeCapability ??= desktopInvoke<{ available: boolean }>("desktop_native_terminal_status")
      .then((status) => status.available)
      .catch(() => false);
    let mounted = true;
    void nativeCapability.then((value) => {
      if (mounted) setAvailable(value);
    });
    return () => {
      mounted = false;
    };
  }, []);
  return available;
}

type Rect = {
  x: number;
  y: number;
  width: number;
  height: number;
};
type Bounds = Rect & {
  viewportWidth: number;
  viewportHeight: number;
};
type Appearance = { colorScheme: "light" | "dark"; fontSize: number };
type TooltipExclusion = Rect & { cornerRadius: number };

// Coalesce layout bursts while preserving the newest presentation. Slow native
// fits must not build an unbounded queue during dragging or session navigation.
let pendingPresentation:
  | { args: Record<string, unknown>; resolve: () => void; reject: (reason: unknown) => void }
  | undefined;
let presenting = false;
async function drainPresentations() {
  presenting = true;
  while (pendingPresentation) {
    const current = pendingPresentation;
    pendingPresentation = undefined;
    try {
      await desktopInvoke<void>("desktop_native_terminal_layout", current.args);
      current.resolve();
    } catch (reason) {
      current.reject(reason);
    }
  }
  presenting = false;
}
function present(
  sessionId: string,
  bounds: Bounds | null,
  focus = false,
  exclusions: TooltipExclusion[] = [],
  appearance?: Appearance,
  release = false,
) {
  return new Promise<void>((resolve, reject) => {
    // Keep an initial/click focus request when a newer geometry or appearance
    // update replaces the pending request for the same visible session.
    if (bounds && pendingPresentation?.args.sessionId === sessionId)
      focus ||= pendingPresentation.args.focus === true;
    pendingPresentation?.resolve();
    pendingPresentation = {
      args: { sessionId, bounds, focus, exclusions, appearance, release },
      resolve,
      reject,
    };
    if (!presenting) void drainPresentations();
  });
}

function contentBounds(host: HTMLElement): Bounds | null {
  if (document.hidden || !host.getClientRects().length) return null;
  // Native views sit above the web compositor. Yield to its floating controls,
  // including dialogs, palettes, menus, and the mobile navigation drawer.
  for (const overlay of document.querySelectorAll(
    'dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
  )) {
    const style = getComputedStyle(overlay);
    // A persistent session list has listbox semantics but is ordinary layout.
    // Floating menus/listboxes live in a popover or use positioned layout.
    if (
      overlay.matches('[role="menu"], [role="listbox"]') &&
      !overlay.closest('[popover], dialog, [role="dialog"], [aria-modal="true"]') &&
      !["absolute", "fixed"].includes(style.position)
    )
      continue;
    if (!host.contains(overlay) && overlay.getClientRects().length && style.visibility !== "hidden")
      return null;
  }
  const rect = host.getBoundingClientRect();
  let left = Math.max(0, rect.left),
    top = Math.max(0, rect.top);
  let right = Math.min(innerWidth, rect.right),
    bottom = Math.min(innerHeight, rect.bottom);
  for (let parent = host.parentElement; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (style.visibility === "hidden" || style.display === "none") return null;
    const box = parent.getBoundingClientRect();
    if (/(hidden|clip|auto|scroll)/.test(style.overflowX)) {
      left = Math.max(left, box.left);
      right = Math.min(right, box.right);
    }
    if (/(hidden|clip|auto|scroll)/.test(style.overflowY)) {
      top = Math.max(top, box.top);
      bottom = Math.min(bottom, box.bottom);
    }
  }
  if (right - left < 1 || bottom - top < 1) return null;
  return {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
    viewportWidth: innerWidth,
    viewportHeight: innerHeight,
  };
}

// Non-interactive hints reveal only their footprint through the native layer.
// Keep the surface, keyboard focus and PTY grid unchanged while hovering.
function tooltipExclusions(bounds: Bounds | null) {
  const exclusions: TooltipExclusion[] = [];
  let animating = false;
  if (bounds) {
    for (const tooltip of document.querySelectorAll('.astryx-tooltip, [role="tooltip"]')) {
      const style = getComputedStyle(tooltip);
      if (!tooltip.getClientRects().length || style.visibility === "hidden") continue;
      animating ||= tooltip.getAnimations().some((animation) => animation.playState === "running");
      const box = tooltip.getBoundingClientRect();
      const x = Math.max(bounds.x, box.left),
        y = Math.max(bounds.y, box.top);
      const right = Math.min(bounds.x + bounds.width, box.right);
      const bottom = Math.min(bounds.y + bounds.height, box.bottom);
      // Preserve the original rounded box across the native content edge.
      // Clipping it first would move the corners and expose the page behind it.
      if (right - x >= 1 && bottom - y >= 1)
        exclusions.push({
          x: box.left,
          y: box.top,
          width: box.width,
          height: box.height,
          cornerRadius: Math.min(
            parseFloat(style.borderTopLeftRadius) || 0,
            box.width / 2,
            box.height / 2,
          ),
        });
    }
  }
  return { exclusions, animating };
}

export function NativeTerminalPane({
  sessionId,
  autoFocus = true,
  onTerminalFocus,
  onRequestSessionListFocus,
}: {
  sessionId: string;
  autoFocus?: boolean;
  onTerminalFocus?: () => void;
  onRequestSessionListFocus?: () => void;
}) {
  const { mode: colorScheme } = useTheme();
  const { zoom, setZoom, resetZoom } = useSessionTerminalZoom(sessionId);
  const appearance = React.useMemo(
    () => ({ colorScheme, fontSize: terminalFontSize(zoom) }),
    [colorScheme, zoom],
  );
  const appearanceRef = React.useRef(appearance);
  appearanceRef.current = appearance;
  const updateRef = React.useRef<() => void>(() => {});
  const [retry, setRetry] = React.useState(0);
  const actions = React.useRef({
    onTerminalFocus,
    onRequestSessionListFocus,
    zoom,
    setZoom,
    resetZoom,
  });
  actions.current = { onTerminalFocus, onRequestSessionListFocus, zoom, setZoom, resetZoom };
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const focusHandlerRef = React.useRef(onTerminalFocus);
  focusHandlerRef.current = onTerminalFocus;
  const [detached, setDetached] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [viewportReady, setViewportReady] = React.useState(false);
  const [eventsReady, setEventsReady] = React.useState(false);
  const viewportRef = React.useRef<ReturnType<typeof createNativeTerminalViewport> | null>(null);
  React.useEffect(() => {
    if (detached) return;
    const viewport = createNativeTerminalViewport(sessionId, (ready) => {
      setViewportReady(ready);
      setError(ready ? null : "Terminal disconnected. Reconnecting…");
    });
    viewportRef.current = viewport;
    return () => {
      viewportRef.current = null;
      viewport.dispose();
      setViewportReady(false);
    };
  }, [sessionId, retry, detached]);
  React.useEffect(() => {
    let disposed = false;
    const unlisten = platform.onNativeTerminalEvent((event) => {
      if (event.sessionId !== sessionId) return;
      const current = actions.current;
      if (event.action === "geometry") viewportRef.current?.update(event);
      else if (event.action === "closed") setDetached(true);
      else if (event.action === "focus") current.onTerminalFocus?.();
      else if (event.action === "session-list") current.onRequestSessionListFocus?.();
      else if (event.action === "zoom-reset") current.resetZoom();
      else if (event.action === "zoom-in") current.setZoom(current.zoom + TERMINAL_ZOOM_STEP);
      else if (event.action === "zoom-out") current.setZoom(current.zoom - TERMINAL_ZOOM_STEP);
    });
    void unlisten
      .then(() => {
        if (!disposed) setEventsReady(true);
      })
      .catch((reason: unknown) => {
        if (!disposed) setError(String(reason));
      });
    return () => {
      disposed = true;
      setEventsReady(false);
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [sessionId, retry]);
  React.useLayoutEffect(() => updateRef.current(), [appearance]);
  React.useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || detached || !viewportReady || !eventsReady) return;
    let disposed = false,
      frame = 0,
      previous = "",
      focused = false;
    const update = () => {
      frame = 0;
      const bounds = contentBounds(host);
      const { exclusions, animating } = tooltipExclusions(bounds);
      if (animating) schedule();
      const appearance = appearanceRef.current;
      const next = JSON.stringify({ bounds, exclusions, appearance });
      if (next === previous) return;
      previous = next;
      const focus = Boolean(bounds && autoFocus && !focused);
      if (focus) {
        focused = true;
        focusHandlerRef.current?.();
      }
      void present(sessionId, bounds, focus, exclusions, appearance).catch((reason: unknown) => {
        if (!disposed) setError(String(reason));
      });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    updateRef.current = schedule;
    const resize = new ResizeObserver(schedule);
    resize.observe(host);
    resize.observe(document.documentElement);
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "aria-hidden", "data-state"],
    });
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    document.addEventListener("visibilitychange", schedule);
    document.addEventListener("toggle", schedule, true);
    schedule();
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      document.removeEventListener("visibilitychange", schedule);
      document.removeEventListener("toggle", schedule, true);
      updateRef.current = () => {};
      void present(sessionId, null, false, [], undefined, true).catch(() => {});
    };
  }, [autoFocus, detached, sessionId, retry, viewportReady, eventsReady]);
  return (
    <VStack width="100%" height="100%" gap={0} style={{ flex: "1 1 0", minWidth: 0, minHeight: 0 }}>
      {error && (
        <StatusNotice
          source="Native terminal"
          status="error"
          title="Terminal could not attach"
          description={error}
          endContent={
            <Button
              label="Retry terminal"
              size="sm"
              onClick={() => {
                setError(null);
                setDetached(false);
                setRetry((value) => value + 1);
              }}
            />
          }
        />
      )}
      <StackItem
        size="fill"
        ref={hostRef}
        tabIndex={0}
        aria-label="Ghostty terminal content"
        data-native-terminal-slot=""
        onFocus={() => {
          if (!detached && viewportReady && eventsReady) {
            onTerminalFocus?.();
            const bounds = contentBounds(hostRef.current!);
            void present(
              sessionId,
              bounds,
              true,
              tooltipExclusions(bounds).exclusions,
              appearance,
            ).catch(() => {});
          }
        }}
      >
        {detached && (
          <VStack padding={4}>
            <Text color="secondary">Terminal disconnected. The session is still running.</Text>
            <Button
              label="Reattach terminal"
              onClick={() => {
                setError(null);
                setDetached(false);
              }}
            />
          </VStack>
        )}
      </StackItem>
    </VStack>
  );
}
