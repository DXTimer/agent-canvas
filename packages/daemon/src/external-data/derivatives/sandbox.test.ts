import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { macosProfile, processorSandboxAvailability, runSandboxedProcess } from "./sandbox";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("a real packaged sandbox permits output writes and denies path escape", async () => {
  const availability = processorSandboxAvailability();
  if (!availability.available || process.platform !== "darwin") return;
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-sandbox-"));
  roots.push(root);
  const output = join(root, "output");
  await mkdir(output);

  await runSandboxedProcess({
    executable: "/bin/sh",
    allowedExecutables: ["/bin/bash"],
    args: ["-c", 'printf safe > "$1"', "--", join(output, "preview.txt")],
    inputRoots: [],
    outputDirectory: output,
    timeoutMs: 5_000,
    maximumLogBytes: 4_096,
  });
  expect(await readFile(join(output, "preview.txt"), "utf8")).toBe("safe");

  await expect(
    runSandboxedProcess({
      executable: "/bin/sh",
      allowedExecutables: ["/bin/bash"],
      args: ["-c", 'printf escaped > "$1"', "--", join(root, "escaped.txt")],
      inputRoots: [],
      outputDirectory: output,
      timeoutMs: 5_000,
      maximumLogBytes: 4_096,
    }),
  ).rejects.toThrow("exited unsuccessfully");
  expect(await Bun.file(join(root, "escaped.txt")).exists()).toBe(false);
});

test("macOS profile grants process execution only to exact configured paths", () => {
  const profile = macosProfile({
    executable: "/opt/agent-canvas/bin/renderer",
    allowedExecutables: ["/opt/agent-canvas/libexec/helper"],
    inputRoots: ["/private/input/document.pdf"],
    outputDirectory: "/private/output",
    readOnlyRoots: ["/opt/agent-canvas/lib"],
  });

  const processExecRule = profile.match(/\(allow process-exec[\s\S]*?\)\n/)?.[0];
  expect(processExecRule).toContain('(literal "/opt/agent-canvas/bin/renderer")');
  expect(processExecRule).toContain('(literal "/opt/agent-canvas/libexec/helper")');
  expect(processExecRule).not.toContain("(subpath");
  expect(profile).not.toContain("(allow mach-lookup)");
  expect(profile).toContain('(global-name "com.apple.system.opendirectoryd.libinfo")');
});

test("the real macOS sandbox denies an executable sibling that was not allowlisted", async () => {
  const availability = processorSandboxAvailability();
  if (!availability.available || process.platform !== "darwin") return;
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-sandbox-sibling-"));
  roots.push(root);
  const output = join(root, "output");
  await mkdir(output);

  await expect(
    runSandboxedProcess({
      executable: "/bin/sh",
      args: ["-c", "/bin/cat /dev/null"],
      inputRoots: [],
      outputDirectory: output,
      timeoutMs: 5_000,
      maximumLogBytes: 4_096,
    }),
  ).rejects.toThrow("exited unsuccessfully");
});
