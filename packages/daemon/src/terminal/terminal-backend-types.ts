export type TerminalExit = {
  exitCode?: number | null;
  signal?: string | number | null;
  attachmentLost?: boolean;
};

export type TerminalSnapshot = string | { data: string; sequence: number };

export type LiveTerminalBackend = {
  readonly source: string;
  write(data: Buffer | string): void;
  /** Submit one complete programmatic prompt without splitting text and Enter. */
  writeLine?(text: string): void;
  resize(cols: number, rows: number): void;
  /** Capture the current screen without changing shared PTY geometry. */
  snapshot?(
    cols: number,
    rows: number,
  ): TerminalSnapshot | undefined | Promise<TerminalSnapshot | undefined>;
  kill(): void;
  /** Acknowledged managed cleanup; attachment loss alone is not a stop. */
  stop?(): Promise<void>;
  onData(listener: (text: string, sequence?: number) => void): void;
  onExit(listener: (exit: TerminalExit) => void): void;
  rmuxEndpoint?(): { socketName: string; sessionName: string };
};
