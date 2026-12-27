import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import {
  controlArg,
  controlOutputPayload,
  renderPaneSnapshot,
  requireRmuxPath,
  rmuxEndpointForSession,
  shellCommand,
  terminalInputTokens,
} from "./rmux-control-helpers";
import type { LiveTerminalBackend, TerminalExit } from "./terminal-backend-types";
import { RmuxOutputStream } from "./rmux-output-stream";

const execFileAsync = promisify(execFile);

export class RmuxControlTerminalBackend implements LiveTerminalBackend {
  readonly source = "rmux-control";
  private readonly rmuxPath: string;
  private readonly socketName: string;
  private readonly sessionName: string;
  private readonly exitReceiptPath: string;
  private readonly control: ChildProcessWithoutNullStreams;
  private readonly dataListeners: Array<(text: string, sequence?: number) => void> = [];
  private readonly output: RmuxOutputStream;
  private readonly outputPoll: ReturnType<typeof setInterval>;
  private readonly exitListeners: Array<(exit: TerminalExit) => void> = [];
  // PTY output events split multi-byte UTF-8 sequences at arbitrary chunk
  // boundaries, so decoding must keep partial sequences between chunks.
  private readonly paneDecoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  private outputBuffer = "";
  private closed = false;
  private exiting = false;
  private exitEmitted = false;
  private readonly pendingLineSubmits = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    sessionId: string,
    command: string,
    args: string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      cols: number;
      rows: number;
      mode?: "start" | "attach";
    },
  ) {
    this.rmuxPath = requireRmuxPath();
    const endpoint = rmuxEndpointForSession(sessionId);
    this.socketName = endpoint.socketName;
    this.sessionName = endpoint.sessionName;
    const receiptDir = join(
      tmpdir(),
      `agent-canvas-managed-exits-${process.getuid?.() ?? "local"}`,
    );
    mkdirSync(receiptDir, { mode: 0o700, recursive: true });
    const receiptOwner = lstatSync(receiptDir);
    if (
      !receiptOwner.isDirectory() ||
      (receiptOwner.mode & 0o077) !== 0 ||
      (process.getuid && receiptOwner.uid !== process.getuid())
    )
      throw new Error("Managed terminal exit receipts require a private owned directory.");
    this.exitReceiptPath = join(receiptDir, `${endpoint.socketName}.managed-exit`);
    if (options.mode !== "attach") {
      this.run(["kill-server"], options.env, true);
      rmSync(this.exitReceiptPath, { force: true });
      this.run(
        [
          "new-session",
          "-d",
          "-s",
          this.sessionName,
          "-x",
          String(options.cols),
          "-y",
          String(options.rows),
          "-c",
          options.cwd,
          // The control client's exit is not the managed process's exit. The
          // wrapper records the process outcome before its pane disappears.
          `${shellCommand([command, ...args])}; agent_canvas_exit=$?; (umask 077; printf '%s' "$agent_canvas_exit" > ${shellCommand([this.exitReceiptPath])}); exit "$agent_canvas_exit"`,
        ],
        options.env,
      );
    } else {
      this.run(["has-session", "-t", this.sessionName], options.env);
    }
    // With the status line on, rmux deducts one row from resize-window
    // heights, so clients would render one row short of what they asked for.
    this.run(["set-option", "-g", "status", "off"], options.env, true);
    this.control = spawn(
      this.rmuxPath,
      ["-L", this.socketName, "-C", "attach-session", "-t", this.sessionName],
      {
        cwd: options.cwd,
        env: options.env,
      },
    );
    this.control.stdout.on("data", (chunk: Buffer) => this.handleControlOutput(chunk));
    this.control.stderr.on("data", (chunk: Buffer) => {
      const text = this.stderrDecoder.write(chunk);
      if (text.trim()) this.emitData(text);
    });
    this.control.on("exit", (exitCode, signal) => this.finishOutput({ exitCode, signal }));
    // A spawn-level failure arrives here as an `error` event, not as a throw:
    // `spawn` returns before posix_spawn reports back, so the caller's
    // try/catch around this constructor never sees it, and unlistened the event
    // is an uncaught exception that ends the daemon over one session that could
    // not start. The likeliest cause is a workspace deleted out from under a
    // session record that still offers Resume — and posix_spawn blames the
    // binary for a missing `cwd` (`ENOENT ... spawn rmux`), so the message is
    // worth putting on the stream. Report it the way a dead terminal reports.
    this.control.on("error", (error: Error) => {
      this.emitData(`${error.message}\r\n`);
      this.emitExit(this.managedExit());
    });
    this.output = new RmuxOutputStream(
      this.socketName,
      this.sessionName,
      options.env,
      options.mode !== "attach",
      (bytes, sequence) => {
        const text = this.paneDecoder.write(bytes);
        if (text) this.emitData(text, sequence);
      },
    );
    // %output wakes the numbered stream promptly. Polling also closes the
    // subscription-start race and drains data produced before control attach.
    this.outputPoll = setInterval(() => this.drainOutput(), 100);
    this.outputPoll.unref?.();
    this.drainOutput();
  }

  write(data: Buffer | string) {
    if (this.closed) return;
    const text = Buffer.isBuffer(data) ? data.toString("utf8") : data;
    const commands: string[] = [];
    for (const token of terminalInputTokens(text)) {
      if (token.literal !== undefined) {
        commands.push(
          `send-keys -l -t ${controlArg(this.sessionName)} ${controlArg(token.literal)}`,
        );
      } else if (token.key) {
        commands.push(`send-keys -t ${controlArg(this.sessionName)} ${token.key}`);
      }
    }
    // Keep a logical input write in one rmux control command list. In
    // particular, Claude Code can ignore an Enter delivered on a later control
    // line while its full-screen composer redraws after the literal text.
    if (commands.length) this.sendControl(commands.join(" ; "));
  }

  writeLine(text: string) {
    if (this.closed) return;
    this.write(text);
    const submitTimer = setTimeout(() => {
      this.pendingLineSubmits.delete(submitTimer);
      if (this.closed) return;
      this.sendControl(`send-keys -t ${controlArg(this.sessionName)} C-m`);
    }, 150);
    this.pendingLineSubmits.add(submitTimer);
    submitTimer.unref?.();
  }

  resize(cols: number, rows: number) {
    if (this.closed) return;
    // Finish the resize before callers capture a snapshot. Previously the
    // asynchronous control command raced snapshot's synchronous resize-window,
    // allowing an old capture request to change the PTY back under a TUI redraw.
    this.run(
      ["resize-window", "-t", this.sessionName, "-x", String(cols), "-y", String(rows)],
      undefined,
      true,
    );
  }

  async snapshot(_cols: number, _rows: number) {
    for (let attempt = 0; attempt < 3 && !this.closed; attempt++) {
      const before = await this.snapshotRevision();
      // This cursor is a stream boundary, not the transcript's revision (rmux
      // also changes the latter for terminal resets). The capture must remain
      // unchanged across this boundary and all of its component CLI reads.
      const nextSequence = await this.output.boundary();
      if (this.closed) return undefined;
      const data = await this.captureSnapshot();
      if (data && before && before === (await this.snapshotRevision())) {
        return { data, sequence: nextSequence - 1 };
      }
    }
    return undefined;
  }

  private async snapshotRevision() {
    return (
      await this.readSnapshotCommand([
        "display-message",
        "-p",
        "-t",
        this.sessionName,
        "#{pane_output_sequence}:#{pane_width}:#{pane_height}",
      ])
    ).trim();
  }

  private async captureSnapshot() {
    if (this.closed) return undefined;
    const target = `${this.sessionName}:0.0`;
    // Captures are read-only: a delayed timer or slow viewer may still pass an
    // older grid. Only resize() owns PTY geometry; replay its actual row count.
    const capture = await this.readSnapshotCommand(["capture-pane", "-p", "-e", "-t", target]);
    const state = (
      await this.readSnapshotCommand([
        "display-message",
        "-p",
        "-t",
        target,
        "#{alternate_on}:#{cursor_x}:#{cursor_y}:#{history_size}:#{mouse_standard_flag}:#{mouse_button_flag}:#{mouse_all_flag}:#{mouse_utf8_flag}:#{mouse_sgr_flag}:#{pane_height}",
      ])
    ).trim();
    const [
      alternate,
      cursorX,
      cursorY,
      historySize,
      mouseStandard,
      mouseButton,
      mouseAll,
      mouseUtf8,
      mouseSgr,
      paneHeight,
    ] = state.split(":");
    const rows = Number(paneHeight);
    if (!Number.isInteger(rows) || rows < 1) return undefined;
    const isAlternate = alternate === "1";
    // With zero history the -S/-E range clamps into the visible screen and
    // would duplicate it into scrollback, so only capture when history exists.
    const historyRows = Math.min(
      Number(historySize) || 0,
      RmuxControlTerminalBackend.maxSnapshotHistoryRows,
    );
    const history =
      isAlternate || historyRows < 1
        ? ""
        : await this.readSnapshotCommand([
            "capture-pane",
            "-p",
            "-e",
            "-S",
            `-${String(historyRows)}`,
            "-E",
            "-1",
            "-t",
            target,
          ]);
    return renderPaneSnapshot(
      capture,
      `${cursorX ?? ""}:${cursorY ?? ""}`,
      rows,
      isAlternate,
      history,
      {
        standard: mouseStandard === "1",
        button: mouseButton === "1",
        all: mouseAll === "1",
        utf8: mouseUtf8 === "1",
        sgr: mouseSgr === "1",
      },
    );
  }

  // Matches the control UI's xterm scrollback so oversized history is not
  // shipped just to be evicted client-side.
  private static readonly maxSnapshotHistoryRows = 5_000;

  kill() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.outputPoll);
    this.output.close();
    for (const timer of this.pendingLineSubmits) clearTimeout(timer);
    this.pendingLineSubmits.clear();
    try {
      this.sendControl(`kill-session -t ${controlArg(this.sessionName)}`);
      this.sendControl("kill-server");
    } catch {
      // Best effort; the process may already be gone.
    }
    try {
      this.control.kill();
    } catch {
      // Best effort cleanup.
    }
    this.run(["kill-server"], undefined, true);
  }

  async stop() {
    try {
      // A successful native kill-server response acknowledges managed cleanup.
      // A failed availability probe alone cannot prove the worker exited.
      this.run(["kill-server"]);
    } catch (error) {
      if (this.managedExit().attachmentLost) throw error;
    }
    this.kill();
  }

  onData(listener: (text: string, sequence?: number) => void) {
    this.dataListeners.push(listener);
  }

  onExit(listener: (exit: TerminalExit) => void) {
    this.exitListeners.push(listener);
  }

  rmuxEndpoint() {
    return { socketName: this.socketName, sessionName: this.sessionName };
  }

  private run(args: string[], env?: NodeJS.ProcessEnv, ignoreFailure = false) {
    try {
      return execFileSync(this.rmuxPath, ["-L", this.socketName, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env,
      });
    } catch (error) {
      if (ignoreFailure) return "";
      throw error;
    }
  }

  private async readSnapshotCommand(args: string[]) {
    // Screen/history captures can take multiple CLI round trips. Keep the
    // daemon free to forward input and drain output while rmux answers them;
    // snapshotRevision brackets the asynchronous reads to reject a torn screen.
    try {
      const { stdout } = await execFileAsync(this.rmuxPath, ["-L", this.socketName, ...args], {
        encoding: "utf8",
      });
      return stdout;
    } catch {
      // A pane can exit while a reconnect or resize is capturing its screen.
      return "";
    }
  }

  private sendControl(command: string) {
    if (this.control.stdin.writable) this.control.stdin.write(`${command}\n`);
  }

  private handleControlOutput(chunk: Buffer) {
    this.outputBuffer += chunk.toString("binary");
    const lines = this.outputBuffer.split(/\n/);
    this.outputBuffer = lines.pop() ?? "";
    for (const line of lines) this.handleControlLine(line.replace(/\r$/, ""));
  }

  private handleControlLine(line: string) {
    const payload = controlOutputPayload(line);
    if (payload !== undefined) {
      this.drainOutput();
      return;
    }
    if (line.startsWith("%exit")) this.finishOutput({});
  }

  private finishOutput(exit: TerminalExit) {
    if (this.exiting || this.exitEmitted) return;
    if (this.closed) {
      this.emitExit(exit);
      return;
    }
    this.exiting = true;
    void this.output
      .drain()
      .catch(() => {})
      .finally(() => this.emitExit(this.managedExit()));
  }

  private drainOutput() {
    if (this.closed) return;
    void this.output.drain().catch((error: Error) => {
      if (this.closed || this.exiting) return;
      this.emitData(`\r\n[terminal stream error: ${error.message}]\r\n`);
      this.emitExit(this.managedExit());
    });
  }

  private managedExit(): TerminalExit {
    try {
      const value = readFileSync(this.exitReceiptPath, "utf8").trim();
      if (/^\d+$/.test(value)) return { exitCode: Number(value) };
    } catch {
      /* An attachment cannot prove that the managed worker ended. */
    }
    return { exitCode: null, attachmentLost: true };
  }

  private emitData(text: string, sequence?: number) {
    for (const listener of this.dataListeners) listener(text, sequence);
  }

  private emitExit(exit: TerminalExit) {
    if (this.exitEmitted) return;
    this.exitEmitted = true;
    this.closed = true;
    clearInterval(this.outputPoll);
    this.output.close();
    for (const timer of this.pendingLineSubmits) clearTimeout(timer);
    this.pendingLineSubmits.clear();
    // A failed RPC stream should detach its control client too, while leaving
    // the independent rmux session available for recovery.
    this.control.kill();
    for (const listener of this.exitListeners) listener(exit);
  }
}

export function rmuxSessionExists(sessionId: string) {
  return probeRmuxSession(sessionId).state === "compatible";
}

export type RmuxSessionProbe =
  | { state: "compatible" }
  | { state: "incompatible"; detail: string }
  | { state: "missing"; detail?: string };

export function probeRmuxSession(sessionId: string): RmuxSessionProbe {
  const rmuxPath = requireRmuxPath();
  const endpoint = rmuxEndpointForSession(sessionId);
  try {
    execFileSync(rmuxPath, ["-L", endpoint.socketName, "has-session", "-t", endpoint.sessionName], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 2_000,
    });
    return { state: "compatible" };
  } catch (error) {
    const failure = error as { stderr?: string | Buffer; message?: string };
    const detail = String(failure.stderr ?? failure.message ?? "")
      .trim()
      .slice(0, 500);
    if (/protocol|incompatible|version mismatch|different version/i.test(detail)) {
      return {
        state: "incompatible",
        detail: detail || "The live rmux server uses an incompatible protocol.",
      };
    }
    return { state: "missing", detail: detail || undefined };
  }
}

export function rmuxSessionCwd(sessionId: string) {
  const rmuxPath = requireRmuxPath();
  const endpoint = rmuxEndpointForSession(sessionId);
  try {
    const cwd = execFileSync(
      rmuxPath,
      [
        "-L",
        endpoint.socketName,
        "display-message",
        "-p",
        "-t",
        `${endpoint.sessionName}:0.0`,
        "#{pane_current_path}",
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 2_000,
      },
    ).trim();
    return cwd || undefined;
  } catch {
    return undefined;
  }
}
