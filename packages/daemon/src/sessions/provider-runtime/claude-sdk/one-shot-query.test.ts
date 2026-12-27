import { expect, test } from "bun:test";
import type { ProviderInstanceRecord } from "@agent-canvas/shared";
import type { Options as SdkOptions } from "@anthropic-ai/claude-agent-sdk";
import { runOneShotSdkQuery } from "./one-shot-query";

test("profile-scoped naming forwards the selected executable and account environment to the SDK", async () => {
  const profile: ProviderInstanceRecord = {
    id: "naming-profile",
    hostId: "local",
    kind: "claude-code",
    transport: "claude-pty",
    label: "Naming profile",
    config: {
      homePath: "/selected/naming-account",
      command: "/selected/bin/claude",
      env: { ANTHROPIC_API_KEY: "explicit-naming-credential" },
    },
    enabled: true,
    createdAt: "",
    updatedAt: "",
  };
  let captured: SdkOptions | undefined;
  await expect(
    runOneShotSdkQuery({
      providerInstance: profile,
      localHostId: "local",
      prompt: "Name this session",
      cwd: process.cwd(),
      runQuery: ({ options }) => {
        captured = options;
        throw new Error("SDK boundary captured");
      },
    }),
  ).rejects.toThrow("SDK boundary captured");
  expect(captured?.pathToClaudeCodeExecutable).toBe("/selected/bin/claude");
  expect(captured?.env?.CLAUDE_CONFIG_DIR).toBe("/selected/naming-account");
  expect(captured?.env?.ANTHROPIC_API_KEY).toBe("explicit-naming-credential");
  expect(captured?.env?.NO_FERMAT).toBe("1");
  let launched = false;
  await expect(
    runOneShotSdkQuery({
      providerInstance: profile,
      localHostId: "other-host",
      prompt: "Name this session",
      cwd: process.cwd(),
      runQuery: () => {
        launched = true;
        throw new Error("Must not launch");
      },
    }),
  ).rejects.toThrow("another host");
  expect(launched).toBe(false);
});

test("an already canceled one-shot call never launches the SDK", async () => {
  const abort = new AbortController();
  abort.abort(new Error("Naming canceled"));
  let launched = false;
  await expect(
    runOneShotSdkQuery({
      prompt: "Name this session",
      cwd: process.cwd(),
      signal: abort.signal,
      runQuery: () => {
        launched = true;
        throw new Error("Must not launch");
      },
    }),
  ).rejects.toThrow("Naming canceled");
  expect(launched).toBe(false);
});
