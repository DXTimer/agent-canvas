import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import {
  defaultClaudeDiscoveryProfile,
  claudeProfileEnvironment,
  isProcessId,
  parseClaudeAgentsOutput,
  readClaudeRegistry,
} from "./claude-telemetry-readers";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture() {
  const configDir = await mkdtemp(join(tmpdir(), "claude-discovery-"));
  directories.push(configDir);
  await mkdir(join(configDir, "sessions"));
  return { configDir, directory: join(configDir, "sessions") };
}

describe("Claude telemetry readers", () => {
  test("scopes the default profile to CLAUDE_CONFIG_DIR", () => {
    expect(
      defaultClaudeDiscoveryProfile({ CLAUDE_CONFIG_DIR: "/tmp/custom-claude" }).configDir,
    ).toBe("/tmp/custom-claude");
  });

  test("default profile preserves native global settings resolution while explicit profiles keep their config directory", () => {
    const profile = { configDir: join(homedir(), ".claude") };
    expect(claudeProfileEnvironment(profile, {}).CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(
      claudeProfileEnvironment(profile, { CLAUDE_CONFIG_DIR: profile.configDir }).CLAUDE_CONFIG_DIR,
    ).toBe(profile.configDir);
    expect(claudeProfileEnvironment({ configDir: "/tmp/other-claude" }, {}).CLAUDE_CONFIG_DIR).toBe(
      "/tmp/other-claude",
    );
  });

  test("process IDs reject zero, negatives, fractional and overflow values", () => {
    for (const value of [0, -1, 1.1, Infinity, 2 ** 31, "123"])
      expect(isProcessId(value)).toBe(false);
    expect(isProcessId(123)).toBe(true);
  });

  test("merges neither schema away and preserves unknown kind and status values", () => {
    const records = parseClaudeAgentsOutput(
      JSON.stringify([
        { sessionId: "native", pid: 1, kind: "interactive", status: "shell" },
        {
          id: "short-id",
          kind: "future-background",
          state: "queued",
          waitingFor: { type: "user_input" },
        },
      ]),
    );
    expect(records[0]).toMatchObject({
      nativeSessionId: "native",
      status: "shell",
      processVerified: false,
    });
    expect(records[1]).toMatchObject({
      backgroundId: "short-id",
      kind: "future-background",
      state: "queued",
      waitingFor: '{"type":"user_input"}',
    });
    expect(records[1]?.nativeSessionId).toBeUndefined();
  });

  test("decodes one bounded JSON roster through wrapper output without interpreting it", () => {
    const output = `wrapper: $(touch /tmp/not-executed)\n[warning] optional notice\n${JSON.stringify([{ sessionId: "native", name: 'square [with "quote"]' }])}\n\u001b[?25h`;
    expect(parseClaudeAgentsOutput(output)[0]?.nativeSessionId).toBe("native");
    expect(parseClaudeAgentsOutput(" \n[]\n")).toEqual([]);
  });

  test("rejects ambiguous, malformed, or unrelated JSON output", () => {
    for (const output of [
      "[]\n[]",
      "failure",
      '[{"pid":123}]',
      '{"error":"denied"}',
      '[{"sessionId":"native"}',
    ]) {
      expect(() => parseClaudeAgentsOutput(output)).toThrow();
    }
    expect(() => parseClaudeAgentsOutput("x".repeat(2 * 1024 * 1024 + 1))).toThrow();
  });

  test("reads only matching live process identities and never key or symlink files", async () => {
    const { configDir, directory } = await fixture();
    const start = "Mon Sep 28 15:48:18 2026";
    const record = {
      pid: 123,
      sessionId: "valid",
      procStart: start,
      status: "busy",
      kind: "interactive",
    };
    await writeFile(join(directory, "123.json"), JSON.stringify(record));
    await writeFile(
      join(directory, "124.json"),
      JSON.stringify({
        ...record,
        pid: 124,
        sessionId: "reused",
        procStart: "Sun Sep 27 15:48:18 2026",
      }),
    );
    await writeFile(
      join(directory, "125.json"),
      JSON.stringify({ ...record, pid: 125, sessionId: "dead" }),
    );
    await writeFile(
      join(directory, "126.json"),
      JSON.stringify({ ...record, pid: 999, sessionId: "mismatch" }),
    );
    await writeFile(join(directory, "0.json"), JSON.stringify({ ...record, pid: 0 }));
    await writeFile(
      join(directory, "127.secret.key"),
      JSON.stringify({ ...record, pid: 127, sessionId: "credential" }),
    );
    await symlink(join(directory, "127.secret.key"), join(directory, "127.json"));
    await writeFile(join(directory, "128.json"), '{"pid":128');
    await writeFile(
      join(directory, "129.json"),
      JSON.stringify({ ...record, pid: 129, procStart: undefined }),
    );
    const records = await readClaudeRegistry(
      { configDir },
      new Map([123, 124, 126, 127, 128, 129].map((pid) => [pid, start])),
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      nativeSessionId: "valid",
      processVerified: true,
      status: "busy",
    });
  });

  test("missing directories and oversized entries are safe empty reads", async () => {
    const { configDir, directory } = await fixture();
    await writeFile(join(directory, "123.json"), "x".repeat(64 * 1024 + 1));
    expect(await readClaudeRegistry({ configDir }, new Map())).toEqual([]);
    expect(await readClaudeRegistry({ configDir: join(configDir, "missing") }, new Map())).toEqual(
      [],
    );
  });
});
