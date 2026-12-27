import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { commandPath } from "../system/commands";
import { RmuxControlTerminalBackend } from "./rmux-terminal-backend";
import type { TerminalExit } from "./terminal-backend-types";
import { TerminalClientChannel } from "./client-flow-control";
import { GhosttyTerminalCore } from "../../../control/src/components/terminal/ghostty/core";
import { ghosttyTheme } from "../../../control/src/components/terminal/ghostty/appearance";

test.skipIf(!commandPath("rmux"))(
  "real rmux snapshots cannot undo a newer resize or use a viewer's stale grid",
  async () => {
    const terminal = new RmuxControlTerminalBackend(
      `snapshot-geometry-${process.pid}-${Date.now()}`,
      "/bin/sh",
      ["-c", "printf 'SNAPSHOT_GEOMETRY_OK'; sleep 10"],
      { cwd: process.cwd(), env: process.env, cols: 120, rows: 40 },
    );
    const { socketName, sessionName } = terminal.rmuxEndpoint();
    const geometry = () =>
      execFileSync(
        commandPath("rmux")!,
        [
          "-L",
          socketName,
          "display-message",
          "-p",
          "-t",
          sessionName,
          "#{pane_width}:#{pane_height}",
        ],
        { encoding: "utf8" },
      ).trim();

    try {
      await Bun.sleep(100);
      terminal.resize(80, 24);
      await Bun.sleep(30);
      expect(geometry()).toBe("80:24");
      // A timer or a slow viewer still holds the previous grid. Capturing its
      // replay must not send a second SIGWINCH or change the shared PTY.
      const snapshot = (await terminal.snapshot(120, 40))!.data;
      expect(geometry()).toBe("80:24");
      expect(snapshot).toContain("SNAPSHOT_GEOMETRY_OK");
      expect(snapshot).toContain("\x1b[24;1H");
      expect(snapshot).not.toContain("\x1b[25;1H");

      terminal.resize(96, 30);
      // A caller may snapshot immediately after resize; the size must already
      // be applied, rather than racing a command on a separate connection.
      const resized = (await terminal.snapshot(80, 24))!.data;
      expect(geometry()).toBe("96:30");
      expect(resized).toContain("\x1b[30;1H");

      const pending = terminal.snapshot(96, 30);
      terminal.resize(88, 28);
      const concurrent = (await pending)!.data;
      expect(geometry()).toBe("88:28");
      expect(concurrent).toContain("\x1b[28;1H");
      expect(concurrent).not.toContain("\x1b[29;1H");
    } finally {
      terminal.kill();
    }
  },
);

test.skipIf(!commandPath("rmux"))(
  "real rmux snapshot restores alternate-screen SGR mouse reporting",
  async () => {
    const terminal = new RmuxControlTerminalBackend(
      `mouse-snapshot-${process.pid}-${Date.now()}`,
      "/bin/sh",
      ["-c", "printf '\\033[?1049h\\033[?1000h\\033[?1006hMOUSE_SNAPSHOT_OK\\n'; sleep 5"],
      {
        cwd: process.cwd(),
        env: process.env,
        cols: 80,
        rows: 24,
      },
    );

    try {
      await Bun.sleep(100);
      const snapshot = (await terminal.snapshot(80, 24))?.data ?? "";

      expect(snapshot).toContain("\x1b[?1049h");
      expect(snapshot).toContain("\x1b[?1000h");
      expect(snapshot).toContain("\x1b[?1006h");
      expect(snapshot).toContain("MOUSE_SNAPSHOT_OK");
    } finally {
      terminal.kill();
    }
  },
);

test.skipIf(!commandPath("rmux"))(
  "real rmux snapshots reconcile queued footer output without duplicating it in Ghostty",
  async () => {
    const terminal = new RmuxControlTerminalBackend(
      `snapshot-order-${process.pid}-${Date.now()}`,
      "/bin/sh",
      [
        "-c",
        "printf 'BODY\\n> '; sleep 0.3; printf '\\nFOOTER_ADDED'; IFS= read -r line; printf '\\nAFTER_SNAPSHOT'; sleep 10",
      ],
      { cwd: process.cwd(), env: process.env, cols: 80, rows: 24 },
    );
    const core = await GhosttyTerminalCore.create(80, 24, 8, 16, ghosttyTheme("dark"), () => {});
    const channel = new TerminalClientChannel({
      socket: { readyState: 1, OPEN: 1, send: (data) => core.write(String(data)) },
    });
    const events: { text: string; sequence?: number }[] = [];
    terminal.onData((text, sequence) => {
      events.push({ text, sequence });
      channel.send(text, sequence);
    });
    const { socketName, sessionName } = terminal.rmuxEndpoint();
    const capture = () =>
      execFileSync(
        commandPath("rmux")!,
        ["-L", socketName, "capture-pane", "-p", "-t", sessionName],
        { encoding: "utf8" },
      ).trimEnd();
    const rendered = () =>
      core
        .snapshot()
        .rowData.map((row) => row.text)
        .join("\n")
        .trimEnd();
    try {
      await Bun.sleep(100);
      // Only the daemon's event loop stops: the real child PTY keeps writing.
      // Its captured screen now includes output still queued for the daemon.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
      expect(await channel.resync(() => terminal.snapshot(80, 24))).toBe(true);
      await Bun.sleep(150);
      expect(rendered()).toBe(capture());
      expect(rendered().match(/FOOTER_ADDED/g)?.length).toBe(1);
      // A delayed packet already covered by the snapshot stays ignored, but a
      // genuinely later event is delivered (no blanket "drop next output").
      const footer = events.find((event) => event.text.includes("FOOTER_ADDED"))!;
      expect(footer.sequence).toBeNumber();
      channel.send(footer.text, footer.sequence);
      expect(rendered()).toBe(capture());
      terminal.write("\r");
      const deadline = Date.now() + 2_000;
      while (!rendered().includes("AFTER_SNAPSHOT") && Date.now() < deadline) await Bun.sleep(20);
      expect(rendered()).toContain("AFTER_SNAPSHOT");
      expect(rendered()).toBe(capture());
    } finally {
      channel.dispose();
      core.dispose();
      terminal.kill();
    }
  },
);

test.skipIf(!commandPath("rmux"))(
  "real rmux submits a logical line after the compositor settles",
  async () => {
    const terminal = new RmuxControlTerminalBackend(
      `atomic-input-${process.pid}-${Date.now()}`,
      "/bin/sh",
      ["-c", "IFS= read -r line; printf 'RMUX_READ:%s\\n' \"$line\"; sleep 1"],
      {
        cwd: process.cwd(),
        env: process.env,
        cols: 80,
        rows: 24,
      },
    );
    let output = "";
    terminal.onData((text) => {
      output += text;
    });

    try {
      await Bun.sleep(100);
      terminal.writeLine("ATOMIC_INPUT_OK");
      const deadline = Date.now() + 2_000;
      while (!output.includes("RMUX_READ:ATOMIC_INPUT_OK") && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(output).toContain("RMUX_READ:ATOMIC_INPUT_OK");
    } finally {
      terminal.kill();
    }
  },
);

test.skipIf(!commandPath("rmux"))(
  "real rmux drains final numbered output before reporting a child exit",
  async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const terminal = new RmuxControlTerminalBackend(
        `exit-output-${process.pid}-${Date.now()}`,
        "/bin/sh",
        ["-c", "sleep .1; printf FINAL_BYTES"],
        { cwd: process.cwd(), env: process.env, cols: 80, rows: 24 },
      );
      let output = "";
      terminal.onData((text) => {
        output += text;
      });
      try {
        await new Promise<TerminalExit>((resolve) => terminal.onExit(resolve));
        expect(output).toBe("FINAL_BYTES");
      } finally {
        terminal.kill();
      }
    }
  },
);

test.skipIf(!commandPath("rmux"))(
  "a workspace that no longer exists surfaces as an exit, not an uncaught error",
  async () => {
    // posix_spawn reports a missing `cwd` as ENOENT against the binary, and the
    // failure arrives on the child as an `error` event after the constructor has
    // returned. Unlistened, that event is an uncaught exception: the daemon dies
    // over one session that could not start.
    const terminal = new RmuxControlTerminalBackend(
      `missing-cwd-${process.pid}-${Date.now()}`,
      "/bin/sh",
      ["-c", "sleep 5"],
      {
        cwd: `/nonexistent-workspace-${process.pid}-${Date.now()}`,
        env: process.env,
        cols: 80,
        rows: 24,
      },
    );
    let output = "";
    const exits: TerminalExit[] = [];
    terminal.onData((text) => {
      output += text;
    });
    terminal.onExit((exit) => exits.push(exit));

    try {
      const deadline = Date.now() + 2_000;
      while (!exits.length && Date.now() < deadline) await Bun.sleep(25);

      expect(exits.length).toBe(1);
      expect(output).toContain("ENOENT");
    } finally {
      terminal.kill();
    }
  },
);
