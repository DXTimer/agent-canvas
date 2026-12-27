const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

export function hasTerminalLineBreak(text: string) {
  return /[\r\n]/.test(text);
}

export function encodeBracketedTerminalPaste(text: string) {
  const normalized = text.replace(/\r?\n/g, "\r");
  return `${BRACKETED_PASTE_START}${normalized}${BRACKETED_PASTE_END}`;
}
