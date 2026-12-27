import { describe, expect, test } from "bun:test";
import {
  RUNTIME_MODES_BY_TRANSPORT,
  CAPABILITIES_BY_TRANSPORT,
  TRANSPORTS_BY_KIND,
  defaultNewSessionInstanceIdForKind,
  isValidTransportForKind,
  runtimeModesForTransport,
  runtimePolicySummary,
  type ProviderTransport,
} from "./provider-runtime";
import { SESSION_RUNTIME_MODES } from "./sessions";

const transports = Object.keys(RUNTIME_MODES_BY_TRANSPORT) as ProviderTransport[];

describe("runtime-mode transport contract", () => {
  test("transports advertise only the runtime policies they enforce", () => {
    for (const transport of transports.filter((candidate) => candidate !== "opencode-sdk")) {
      expect(runtimeModesForTransport(transport)).toEqual(SESSION_RUNTIME_MODES);
    }
    expect(runtimeModesForTransport("opencode-sdk")).toEqual(["approval-required", "full-access"]);
  });

  test("every supported transport/mode pair has explicit native-policy diagnostics", () => {
    for (const transport of transports) {
      for (const mode of runtimeModesForTransport(transport)) {
        expect(runtimePolicySummary(transport, mode).trim()).not.toBe("");
      }
    }
    expect(runtimePolicySummary("claude-pty", "full-access")).toContain(
      "--dangerously-skip-permissions",
    );
    expect(runtimePolicySummary("codex-app-server", "auto")).toContain("AI review");
  });
});

test("public profiles expose only approved harnesses and structured defaults", () => {
  expect(Object.keys(CAPABILITIES_BY_TRANSPORT).sort()).toEqual([
    "claude-pty",
    "claude-sdk",
    "codex-app-server",
    "codex-pty",
    "opencode-sdk",
  ]);
  expect(defaultNewSessionInstanceIdForKind("claude-code")).toBe("claude-sdk");
  expect(defaultNewSessionInstanceIdForKind("codex-cli")).toBe("codex-app-server");
  for (const kind of ["cursor", "grok", "antigravity", "acp"] as const)
    expect(TRANSPORTS_BY_KIND[kind]).toEqual([]);
  expect(isValidTransportForKind("codex-cli", "codex-json" as never)).toBe(false);
  expect(isValidTransportForKind("claude-code", "acp" as never)).toBe(false);
  expect(CAPABILITIES_BY_TRANSPORT["codex-pty"].terminalSurface).toBe(true);
  expect(CAPABILITIES_BY_TRANSPORT["codex-app-server"].terminalSurface).toBe(false);
});
