import React from "react";
import { NativeTerminalPane, useNativeTerminalAvailable } from "./NativeTerminalPane";
import { desktopInvoke } from "../../platform";

import type { SessionTerminalPane as SessionTerminalPaneComponent } from "./SessionTerminalPane";

/**
 * The lazy boundary that keeps Ghostty off the boot path.
 *
 * The pane imports the browser adapter. Its WASM engine and symbol font load
 * when the first terminal is created. None belongs on the application's
 * startup path when the operator has not opened a terminal.
 *
 * Every call site must import the pane from here rather than from the module
 * itself; a single static import anywhere puts the chunk straight back into the
 * boot graph, silently and without failing any test.
 */
const LazySessionTerminalPane = React.lazy(() => import("./SessionTerminalPane"));

export function SessionTerminalPane(
  props: React.ComponentProps<typeof SessionTerminalPaneComponent>,
) {
  const nativeAvailable = useNativeTerminalAvailable();
  const target = `${props.hostId ?? ""}:${props.sessionId}:${props.live}:${nativeAvailable}`;
  const [prepared, setPrepared] = React.useState<{ target: string; native: boolean }>();
  React.useEffect(() => {
    let disposed = false;
    if (nativeAvailable === undefined) return;
    if (!nativeAvailable || !props.live) return;
    void desktopInvoke<boolean>("desktop_native_terminal_prepare", {
      sessionId: props.sessionId,
      hostId: props.hostId ?? null,
    })
      .catch(() => false)
      .then((native) => {
        if (!disposed) setPrepared({ target, native });
      });
    return () => {
      disposed = true;
    };
  }, [nativeAvailable, props.hostId, props.live, props.sessionId, target]);
  // Avoid a competing browser attach/resize while the native capability loads.
  if (
    nativeAvailable === undefined ||
    (nativeAvailable && props.live && (!prepared || prepared.target !== target))
  )
    return null;
  if (nativeAvailable && props.live && prepared?.native)
    return (
      <NativeTerminalPane
        key={props.sessionId}
        sessionId={props.sessionId}
        autoFocus={props.autoFocus}
        onTerminalFocus={props.onTerminalFocus}
        onRequestSessionListFocus={props.onRequestSessionListFocus}
      />
    );
  // Both call sites render this inside an already-sized container, so there is
  // no layout to hold open while the chunk loads and a spinner would only flash.
  return (
    <React.Suspense fallback={null}>
      <LazySessionTerminalPane {...props} />
    </React.Suspense>
  );
}
