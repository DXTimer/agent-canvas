/**
 * @file session-body-focus.ts
 * @input A session body root element and whether the session has a live terminal.
 * @output Moves DOM focus to whichever control in the session body can actually
 *         accept the next keystroke.
 * @position Used by SessionDetailBody to service a `sessionFocusRequest` bump.
 *
 * Why this exists: "open the session" used to mean "flip sessionKeyboardRegion
 * to terminal", and the terminal focused on the TRANSITION of that flag. Once
 * the user clicked anywhere in the session body the flag was already "terminal",
 * so pressing Enter changed no state, re-ran no effect, and focused nothing -
 * the session looked interactive but swallowed every key. Focus is a level, not
 * an edge: the caller bumps a counter and we re-resolve a real target here.
 */

/** Marks the wrapper whose descendant control should receive focus. */
export const SESSION_FOCUS_ATTR = "data-session-focus";
export type SessionFocusTarget = "user-input" | "approval-approve" | "follow-up";

/** A return to the list invalidates the old request, including on remount. */
export function scheduleSessionFocusRequest({
  request,
  ownsKeyboard,
  cancelledRequest,
  prepare,
  focus,
  schedule = (callback, delay) => window.setTimeout(callback, delay),
  cancel = (timer) => window.clearTimeout(timer),
}: {
  request: number;
  ownsKeyboard: boolean;
  cancelledRequest: { current: number };
  prepare: () => void;
  focus: () => unknown;
  schedule?: (callback: () => void, delay: number) => number;
  cancel?: (timer: number) => void;
}): (() => void) | undefined {
  if (!ownsKeyboard) {
    cancelledRequest.current = request;
    return undefined;
  }
  if (!request || request <= cancelledRequest.current) return undefined;
  prepare();
  // The requested terminal pane may mount on the next commit.
  const timers = [0, 60].map((delay) => schedule(focus, delay));
  return () => timers.forEach(cancel);
}

/**
 * The primary pane stays mounted and is hidden with `display:none` while the
 * rich view shows, so it must be excluded by its `aria-hidden` marker rather
 * than by visibility probing — a hidden terminal accepts focus but shows nothing.
 */
const VISIBLE_TERMINAL_SELECTOR = [
  '[data-testid="session-primary-terminal"]:not([aria-hidden="true"]) [data-terminal-input]',
  ".right-panel-content-astryx [data-terminal-input]",
].join(", ");

function focusTarget(root: ParentNode, target: SessionFocusTarget): boolean {
  const wrapper = root.querySelector(`[${SESSION_FOCUS_ATTR}="${target}"]`);
  if (!wrapper) return false;
  const control = wrapper.querySelector<HTMLElement>("textarea, input, button");
  if (!control) return false;
  control.focus();
  return true;
}

/**
 * Focus the control that can take the next keystroke, preferring the terminal
 * when the session has one. Returns false when the body offers no such control,
 * which lets the caller retry on a later frame (a right-panel pane may not have
 * mounted yet).
 */
export function focusSessionBody(root: HTMLElement | null, wantsTerminal: boolean): boolean {
  if (!root) return false;

  if (wantsTerminal) {
    // Focusing the helper textarea is exactly what Ghostty's own focus() does, and
    // it sidesteps terminalPaneCache's `live` guard — a session whose attachment
    // is briefly not "attached" must still accept the caret.
    const terminal = root.querySelector<HTMLElement>(VISIBLE_TERMINAL_SELECTOR);
    if (terminal) {
      terminal.focus();
      return true;
    }
  }

  // Provider requests load separately from historical runtime events. Follow
  // the controls actually displayed, including when history is stale or absent.
  return (
    focusTarget(root, "user-input") ||
    focusTarget(root, "approval-approve") ||
    focusTarget(root, "follow-up")
  );
}
