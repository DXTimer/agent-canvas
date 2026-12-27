export type TerminalFocusKeyEvent = Pick<
  KeyboardEvent,
  "key" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey"
>;

/**
 * Keys reserved by the control surface for leaving a focused PTY. Plain
 * Escape and every unmodified character remain available to the terminal.
 */
export function requestsSessionListFocus(event: TerminalFocusKeyEvent) {
  if (event.key === "F6") return true;
  return (
    event.key === "Escape" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey
  );
}
