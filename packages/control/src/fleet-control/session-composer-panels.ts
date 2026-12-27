import React from "react";

/**
 * Session-level actions that open a panel inside the session's composer drawer.
 * The session header owns the menu entry (switching profile is a session
 * action, not a message setting); the composer owns the panel, because the
 * panel needs the composer's live conversation state.
 */
export type SessionComposerPanel = "provider";

const EVENT = "agent-canvas:session-composer-panel";

export function openSessionComposerPanel(sessionId: string, panel: SessionComposerPanel) {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { sessionId, panel } }));
}

export function useSessionComposerPanelRequests(
  sessionId: string,
  onOpen: (panel: SessionComposerPanel) => void,
) {
  const latest = React.useRef(onOpen);
  latest.current = onOpen;
  React.useEffect(() => {
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: string; panel: SessionComposerPanel }>)
        .detail;
      if (detail?.sessionId === sessionId) latest.current(detail.panel);
    };
    window.addEventListener(EVENT, receive);
    return () => window.removeEventListener(EVENT, receive);
  }, [sessionId]);
}
