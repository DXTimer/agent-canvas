/**
 * Terminal-to-host device reports, which must never reach the PTY.
 *
 * An interactive prompt makes the CLI ask the terminal about itself — Claude
 * Code opens one with `ESC[?2004h ESC[?1004h ESC[c`, where `ESC[c` (Primary
 * Device Attributes) is a question. Prose never asks anything, which is exactly
 * why this only ever broke prompts.
 *
 * rmux answers that question itself (verified: it replies `ESC[?1;2c`), so the
 * CLI is already satisfied before any viewer is involved. But the query is also
 * part of the pane output we broadcast, and every attached xterm answers it too
 * — spontaneously, with no user input. Those answers come back as ordinary
 * input frames and were written straight into the shared PTY, so the CLI
 * received an unsolicited `ESC[?1;2c` as *keystrokes* at the exact moment its
 * selection prompt opened. The leading ESC reads as cancel.
 *
 * One viewer is enough to trigger it; each extra viewer adds another copy.
 *
 * These shapes only ever originate from a terminal emulator answering a query.
 * No human produces one by pressing keys, and xterm emits each as its own frame,
 * so matching the WHOLE frame keeps this from ever swallowing real input — a
 * pasted string that merely contains such a sequence still goes through.
 */

/** Exactly what @xterm/xterm answers, verified against the shipped build. */
const DEVICE_REPORTS = [
  // Primary / secondary device attributes: ESC[?1;2c, ESC[>0;276;0c
  /^\x1b\[[?>=][0-9;]*c$/,
  // Cursor position report (DSR 6): ESC[1;1R
  /^\x1b\[[0-9]+;[0-9]+R$/,
  // Device status report (DSR 5): ESC[0n
  /^\x1b\[[0-9]+n$/,
  // Mode report (DECRPM): ESC[?2004;2$y
  /^\x1b\[\?[0-9;]*\$y$/,
];

export function isTerminalDeviceReport(input: Buffer | string): boolean {
  const text = Buffer.isBuffer(input) ? input.toString("utf8") : input;
  if (!text.startsWith("\x1b[")) return false;
  return DEVICE_REPORTS.some((pattern) => pattern.test(text));
}
