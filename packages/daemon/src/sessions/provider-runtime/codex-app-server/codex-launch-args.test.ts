import { describe, expect, test } from "bun:test";
import { codexAppServerArgs, tokenizeCodexLaunchArgs } from "./codex-launch-args";

describe("Codex launch arguments", () => {
  test("tokenizes quotes without invoking a shell and keeps app-server first", () => {
    expect(codexAppServerArgs({ launchArgs: '--strict-config --enable "responses api"' })).toEqual([
      "app-server",
      "--strict-config",
      "--enable",
      "responses api",
    ]);
    expect(tokenizeCodexLaunchArgs("-c model=gpt-5.6\\ codex")).toEqual([
      "-c",
      "model=gpt-5.6 codex",
    ]);
  });

  test("rejects malformed, repeated-subcommand, and oversized input", () => {
    expect(() => tokenizeCodexLaunchArgs("'unterminated")).toThrow("unterminated quote");
    expect(() => tokenizeCodexLaunchArgs("app-server --strict-config")).toThrow("must not repeat");
    expect(() => tokenizeCodexLaunchArgs("x".repeat(5_000))).toThrow("too large");
    expect(() => tokenizeCodexLaunchArgs(["--strict-config"])).toThrow("must be a string");
  });
});
