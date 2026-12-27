import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBoundedProcess } from "./runner";

test("runs a real subprocess with a bounded, minimal environment", async () => {
  const result = await runBoundedProcess({
    executable: process.execPath,
    args: [
      "-e",
      "process.stdout.write(JSON.stringify({secret:process.env.TEST_SECRET ?? null,lang:process.env.LANG}))",
    ],
    cwd: process.cwd(),
    env: { DERIVATIVE_MODE: "test" },
    timeoutMs: 5_000,
    maximumLogBytes: 4_096,
  });

  expect(JSON.parse(new TextDecoder().decode(result.stdout))).toEqual({
    secret: null,
    lang: "C.UTF-8",
  });
});

test("terminates subprocesses that exceed time or log limits", async () => {
  await expect(
    runBoundedProcess({
      executable: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: process.cwd(),
      timeoutMs: 25,
      maximumLogBytes: 1_024,
    }),
  ).rejects.toThrow("exited unsuccessfully");

  await expect(
    runBoundedProcess({
      executable: process.execPath,
      args: ["-e", "process.stdout.write('x'.repeat(4096))"],
      cwd: process.cwd(),
      timeoutMs: 5_000,
      maximumLogBytes: 32,
    }),
  ).rejects.toThrow("log output exceeded");
});

test.skipIf(process.platform === "win32")(
  "times out when an escaped descendant retains the output pipe",
  async () => {
    await expect(
      runBoundedProcess({
        executable: process.execPath,
        args: [
          "-e",
          `
          const { spawn } = require("node:child_process");
          spawn(process.execPath, ["-e", "setTimeout(() => {}, 800)"], {
            detached: true, stdio: ["ignore", "inherit", "inherit"]
          }).unref();
        `,
        ],
        cwd: process.cwd(),
        timeoutMs: 300,
        maximumLogBytes: 1_024,
      }),
    ).rejects.toThrow("exited unsuccessfully");
  },
);

test.skipIf(process.platform === "win32")(
  "terminates the detached process group after a successful leader exits",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-canvas-process-group-"));
    const marker = join(root, "descendant-survived");
    try {
      await runBoundedProcess({
        executable: process.execPath,
        args: [
          "-e",
          `
            const { spawn } = require("node:child_process");
            const descendant = spawn(process.execPath, [
              "-e",
              "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'alive'), 250)",
              ${JSON.stringify(marker)}
            ], { stdio: "ignore" });
            descendant.unref();
          `,
        ],
        cwd: root,
        timeoutMs: 5_000,
        maximumLogBytes: 1_024,
      });

      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
