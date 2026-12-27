import { expect, test } from "bun:test";
import {
  bootstrapHostRequestSchema,
  updateHostDaemonRequestSchema,
} from "@agent-canvas/shared/schemas/host";
import { existingHostRegistrationState, newHostRegistrationState } from "./host-registration-state";
import { daemonUpdateRequest, sshSetupRequest } from "./host-registration-requests";
import type { Machine, State } from "./types";

function sshState() {
  return {
    ...newHostRegistrationState("mac-mini.local"),
    rUser: "developer",
    rSecret: "~/.ssh/id_ed25519",
  } as unknown as State;
}

test("ssh setup payload satisfies the strict bootstrap schema", () => {
  const request = sshSetupRequest(sshState());
  expect(request.address).toBe("mac-mini.local");
  expect(bootstrapHostRequestSchema.safeParse(request).success).toBe(true);
});

test("daemon update payload drops address for the strict update schema", () => {
  const request = daemonUpdateRequest(sshState());
  expect(request).not.toHaveProperty("address");
  expect(updateHostDaemonRequestSchema.safeParse(request).success).toBe(true);
  expect(updateHostDaemonRequestSchema.safeParse(sshSetupRequest(sshState())).success).toBe(false);
});

test("updating an existing machine preserves its non-default daemon port", () => {
  const machine = {
    id: "mini",
    addr: "http://100.64.0.10:4127",
    approvedRoots: [],
    allowedTools: ["claude", "codex"],
  } as unknown as Machine;
  const state = {
    ...sshState(),
    ...existingHostRegistrationState(machine, "update"),
    rUser: "operator",
  } as State;

  expect(state.rDaemonPort).toBe("4127");
  expect(daemonUpdateRequest(state).daemonPort).toBe(4127);
  expect(updateHostDaemonRequestSchema.safeParse(daemonUpdateRequest(state)).success).toBe(true);
});

test("an HTTPS reverse proxy does not become the daemon listener port", () => {
  const machine = {
    id: "proxy",
    addr: "https://herald.example:8443",
    approvedRoots: [],
    allowedTools: [],
  } as unknown as Machine;
  expect(existingHostRegistrationState(machine, "update").rDaemonPort).toBe("43187");
});
