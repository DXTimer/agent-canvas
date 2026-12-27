import { expect, test } from "bun:test";
import { directDaemonPort } from "./host";

test("direct daemon addresses retain custom ports for update defaults", () => {
  expect(directDaemonPort("http://100.64.0.10:4127")).toBe(4127);
  expect(directDaemonPort("mini.local:4127")).toBe(4127);
  expect(directDaemonPort("http://[fd00::1]:4127/")).toBe(4127);
});

test("proxy and invalid addresses leave listener selection to the caller", () => {
  expect(directDaemonPort("https://herald.example:8443")).toBeUndefined();
  expect(directDaemonPort("https://herald.example")).toBeUndefined();
  expect(directDaemonPort("http://herald.example")).toBeUndefined();
  expect(directDaemonPort("http://invalid:port")).toBeUndefined();
});
