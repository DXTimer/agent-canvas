import { describe, expect, test } from "bun:test";
import type { HostRecord } from "@agent-canvas/shared";
import { assertPathApprovedForHost } from "./trust";

function remoteHost(approvedRoots: string[]): HostRecord {
  const timestamp = new Date().toISOString();
  return {
    id: "remote-1",
    name: "Remote worker",
    address: "http://100.64.0.12:4127",
    daemonVersion: "test",
    capabilities: [],
    lastSeen: timestamp,
    status: "online",
    reachableVia: "tailscale",
    pairing: {
      state: "paired",
      lastSeen: timestamp,
      address: "http://100.64.0.12:4127",
      approvedRoots,
      allowedRuntimeAdapters: ["claude-code", "codex-cli"],
      terminalPermission: true,
      readOnly: false,
    },
  };
}

describe("approved root policy", () => {
  test("an empty root set denies filesystem access", () => {
    expect(() =>
      assertPathApprovedForHost(
        remoteHost([]),
        "/Users/example/Projects/repo",
        "Session context",
        "local-1",
      ),
    ).toThrow("has no approved roots");
  });

  test("an approved root permits descendants but not prefix lookalikes", () => {
    const host = remoteHost(["/Users/example/Projects"]);
    expect(() =>
      assertPathApprovedForHost(host, "/Users/example/Projects/repo", "Session context", "local-1"),
    ).not.toThrow();
    expect(() =>
      assertPathApprovedForHost(
        host,
        "/Users/example/Projects-elsewhere/repo",
        "Session context",
        "local-1",
      ),
    ).toThrow("outside the approved roots");
  });
});
