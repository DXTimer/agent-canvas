/** Clipboard writes arrive asynchronously in the PTY stream (OSC 52). */
export const MAX_TERMINAL_CLIPBOARD_LENGTH = 1024 * 1024;

type State = "text" | "escape" | "osc" | "osc-escape" | "string" | "string-escape";

/** Observe OSC without changing the bytes Ghostty receives. Never answer clipboard queries. */
export class TerminalClipboardParser {
  private state: State = "text";
  private payload = "";
  private overflow = false;

  reset(): void {
    this.state = "text";
    this.payload = "";
    this.overflow = false;
  }

  write(data: string | Uint8Array, onCopy: (text: string) => void): void {
    for (let index = 0; index < data.length; index++) {
      const code = typeof data === "string" ? data.charCodeAt(index) : data[index]!;
      if (code === 0x18 || code === 0x1a) {
        this.reset();
        continue;
      }
      switch (this.state) {
        case "text":
          if (code === 0x1b) this.state = "escape";
          break;
        case "escape":
          if (code === 0x5d) {
            this.payload = "";
            this.overflow = false;
            this.state = "osc";
          } else if ([0x50, 0x58, 0x5e, 0x5f].includes(code)) {
            // DCS/SOS/PM/APC can contain escape-like text, including Claude's
            // duplicate tmux passthrough copy. Do not interpret it as OSC.
            this.state = "string";
          } else if (code !== 0x1b) this.state = "text";
          break;
        case "osc":
          if (code === 0x07) this.finish(onCopy);
          else if (code === 0x1b) this.state = "osc-escape";
          else if (!this.overflow) {
            if (this.payload.length >= MAX_TERMINAL_CLIPBOARD_LENGTH) {
              this.payload = "";
              this.overflow = true;
            } else this.payload += String.fromCharCode(code);
          }
          break;
        case "osc-escape":
          if (code === 0x5c) this.finish(onCopy);
          else {
            this.reset();
            if (code === 0x1b) this.state = "escape";
          }
          break;
        case "string":
          if (code === 0x1b) this.state = "string-escape";
          break;
        case "string-escape":
          if (code === 0x5c) this.state = "text";
          else if (code !== 0x1b) this.state = "string";
          break;
      }
    }
  }

  private finish(onCopy: (text: string) => void): void {
    const payload = this.payload;
    const overflow = this.overflow;
    this.reset();
    if (overflow) return;
    const match = /^52;[cps]*;([A-Za-z0-9+/]*={0,2})$/.exec(payload);
    if (!match) return;
    let text: string;
    try {
      const bytes = Uint8Array.from(atob(match[1]!), (character) => character.charCodeAt(0));
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return;
    }
    onCopy(text);
  }
}
