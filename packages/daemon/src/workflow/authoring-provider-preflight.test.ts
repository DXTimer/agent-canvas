import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claudeSdkExecutableCandidates,
  preflightAuthoringDirectory,
  preflightClaudeAuthoringExecutable,
} from "./authoring-provider-preflight";
import { COMPILED_CLAUDE_EXECUTABLE_ENV } from "../sessions/provider-runtime/claude-sdk/one-shot-query";

test("authoring preflight rejects a missing managed directory", () => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-preflight-"));
  try {
    expect(() => preflightAuthoringDirectory(directory)).not.toThrow();
    expect(() => preflightAuthoringDirectory(join(directory, "missing"))).toThrow("unavailable");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("authoring preflight reports an unusable Claude executable before enqueue", () => {
  const previous = process.env[COMPILED_CLAUDE_EXECUTABLE_ENV];
  process.env[COMPILED_CLAUDE_EXECUTABLE_ENV] = "/nonexistent/claude-sdk-executable";
  try {
    expect(() => preflightClaudeAuthoringExecutable()).toThrow("cannot run on this host");
  } finally {
    if (previous === undefined) delete process.env[COMPILED_CLAUDE_EXECUTABLE_ENV];
    else process.env[COMPILED_CLAUDE_EXECUTABLE_ENV] = previous;
  }
});

test("authoring preflight checks the same Linux package order as the Claude SDK", () => {
  expect(claudeSdkExecutableCandidates("linux", "x64", true)).toEqual([
    "@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude",
    "@anthropic-ai/claude-agent-sdk-linux-x64/claude",
  ]);
  expect(claudeSdkExecutableCandidates("linux", "x64", false)).toEqual([
    "@anthropic-ai/claude-agent-sdk-linux-x64/claude",
    "@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude",
  ]);
});
