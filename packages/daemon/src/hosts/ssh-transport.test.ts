import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandFailureMessage } from "./ssh-transport";

// Exercise the subprocess boundary in a separate controller so PATH changes
// cannot affect other tests. This double is unit coverage, not SSH acceptance.
async function uploadProbe(timeoutMs: number, transferMs: number) {
  const dir = mkdtempSync(join(tmpdir(), "agent-canvas-upload-test-"));
  const reportPath = join(dir, "scp.json");
  const transportUrl = new URL("./ssh-transport.ts", import.meta.url).href;
  try {
    writeFileSync(
      join(dir, "scp"),
      `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const keyPath = args[args.indexOf("-i") + 1];
writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({ args, keyPath }));
await new Promise(resolve => setTimeout(resolve, ${transferMs}));
if (!existsSync(keyPath)) process.exit(9);
`,
      { mode: 0o700 },
    );
    const controller = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import { scpToRemote } from ${JSON.stringify(transportUrl)};
let timerFired = false;
const timer = setTimeout(() => { timerFired = true; }, 10);
let error = "";
try {
  await scpToRemote({ sshUser: "tester", sshPort: 2222, sshAuth: {
    kind: "key", keyPathOrValue: "-----BEGIN PRIVATE KEY-----\\nunit test\\n-----END PRIVATE KEY-----"
  } }, "http://example.test:4127", "/tmp/archive.tgz", "~/daemon/archive.tgz", ${timeoutMs});
} catch (failure) { error = failure.message; }
clearTimeout(timer);
console.log(JSON.stringify({ timerFired, error }));`,
      ],
      { env: { ...process.env, PATH: dir }, stdout: "pipe", stderr: "pipe" },
    );
    const stdout = await new Response(controller.stdout).text();
    const stderr = await new Response(controller.stderr).text();
    expect(await controller.exited).toBe(0);
    expect(stderr).toBe("");
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      args: string[];
      keyPath: string;
    };
    expect(existsSync(report.keyPath)).toBe(false);
    return { ...JSON.parse(stdout), args: report.args };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an upload keeps the controller responsive and retains its inline key until exit", async () => {
  const result = await uploadProbe(2_000, 100);
  expect(result.error).toBe("");
  expect(result.timerFired).toBe(true);
  expect(result.args).toContain("BatchMode=yes");
  expect(result.args).toContain("ServerAliveInterval=15");
  expect(result.args).toContain("2222");
  expect(result.args.at(-1)).toBe("tester@example.test:~/daemon/archive.tgz");
});

test("a timed-out upload rejects and removes its temporary key", async () => {
  const result = await uploadProbe(2_000, 5_000);
  expect(result.timerFired).toBe(true);
  expect(result.error).toContain("transfer limit");
});

test("legacy spawnSync timeouts get an actionable SSH message", () => {
  expect(commandFailureMessage(new Error("spawnSync scp ETIMEDOUT"))).toContain("timed out");
});
