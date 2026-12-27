const SYNCHRONIZED_OUTPUT_END = "\x1b[?2026l";

/** Find DEC 2026 completion boundaries even when a PTY chunk splits the marker. */
export class SynchronizedOutputEndParser {
  private matched = 0;

  reset(): void {
    this.matched = 0;
  }

  /** Offsets immediately after each completion marker in this chunk. */
  write(data: string | Uint8Array): number[] {
    const boundaries: number[] = [];
    for (let index = 0; index < data.length; index += 1) {
      const code = typeof data === "string" ? data.charCodeAt(index) : data[index]!;
      if (code === SYNCHRONIZED_OUTPUT_END.charCodeAt(this.matched)) {
        this.matched += 1;
        if (this.matched === SYNCHRONIZED_OUTPUT_END.length) {
          boundaries.push(index + 1);
          this.matched = 0;
        }
      } else {
        // ESC is unique within the marker, so a mismatch can only restart here.
        this.matched = code === 0x1b ? 1 : 0;
      }
    }
    return boundaries;
  }
}
