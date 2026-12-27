import { expect, test } from "bun:test";
import { CodexStderrTail, capturePrivateCodexStderr } from "./codex-stderr-tail";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("stderr keeps actionable failures while redacting split credentials and bounding oversized lines", () => {
  const tail = new CodexStderrTail();
  tail.push("authorization: Bear");
  tail.push('er sensitive-token\n{"access_token":"secret-token"}\n');
  tail.push("https://name:password@example.test/callback?code=private-code\n");
  tail.push("sk-abcdefghijklmnopqrstuvwxyz eyJfirst.eyJpayload.signature\n");
  tail.push("x".repeat(100_000));
  tail.push("\nerror: failed to load native rollout\n");
  expect(tail.text()).toContain("failed to load native rollout");
  expect(tail.text()).toContain("[Oversized stderr line omitted]");
  expect(tail.text()).not.toMatch(
    /sensitive-token|secret-token|private-code|abcdefghijklmnopqrstuvwxyz|eyJfirst|name:password/,
  );
  expect(tail.text().length).toBeLessThanOrEqual(4096);
  for (let i = 0; i < 1000; i++) tail.push(`bounded line ${i}\n`);
  expect(tail.text()).toContain("bounded line 999");
  expect(tail.text().length).toBeLessThanOrEqual(4096);
});

test("explicit private stderr diagnostics use unique mode0600 files outside public events", async () => {
  const directory = await mkdtemp(join(tmpdir(), "canvas-private-stderr-"));
  try {
    const tail = new CodexStderrTail();
    tail.push("api_key=private-key\nFailed to read rollout\n");
    capturePrivateCodexStderr("session-proof", tail, directory);
    const names = await readdir(directory);
    expect(names).toHaveLength(1);
    const path = join(directory, names[0]!);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      sessionId: "session-proof",
      stderr: "api_key=[REDACTED]\nFailed to read rollout",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
