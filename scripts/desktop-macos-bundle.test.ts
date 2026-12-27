import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

test.skipIf(process.platform !== "darwin")(
  "Cargo runner supplies a real macOS bundle identity and preserves application arguments",
  () => {
    const directory = mkdtempSync(join(tmpdir(), "desktop runner with spaces "));
    try {
      const source = join(directory, "identity.swift");
      const executable = join(directory, "identity-probe");
      writeFileSync(
        source,
        `import AppKit
_ = NSApplication.shared
let app = NSRunningApplication.current
let data = try JSONSerialization.data(withJSONObject: [
  "bundleIdentifier": app.bundleIdentifier ?? "",
  "bundlePath": Bundle.main.bundlePath,
  "arguments": Array(CommandLine.arguments.dropFirst())
])
FileHandle.standardOutput.write(data)
FileHandle.standardOutput.write(Data([10]))
`,
      );
      const compiled = spawnSync("swiftc", [source, "-o", executable], { encoding: "utf8" });
      expect(compiled.status, compiled.stderr).toBe(0);
      const args = ["argument with spaces", "quote'\"", "日本語"];
      const result = spawnSync(
        resolve(import.meta.dirname, "desktop-macos-runner.sh"),
        [executable, ...args],
        {
          encoding: "utf8",
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const identity = JSON.parse(result.stdout);
      expect(identity.bundleIdentifier).toBe("com.simplyq.agentcanvas");
      expect(identity.bundlePath).toBe(join(directory, "desktop-dev/Agent Canvas.app"));
      expect(identity.arguments).toEqual(args);
      const signature = spawnSync("codesign", ["--verify", "--strict", identity.bundlePath], {
        encoding: "utf8",
      });
      expect(signature.status, signature.stderr).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  30_000,
);
