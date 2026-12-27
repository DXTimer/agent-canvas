import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { desktopDevelopmentEnvironment } from "./desktop-development";
import { developmentPorts, requireDevelopmentPort } from "./development-ports";

test("desktop uses the resolved development ports without inheriting app secrets or stale ports", () => {
  expect(developmentPorts({})).toEqual({ daemon: 43187, control: 5173 });
  expect(
    desktopDevelopmentEnvironment(
      {
        AGENT_CANVAS_DAEMON_PORT: "4321",
        AGENT_CANVAS_CONTROL_PORT: "5321",
        PROVIDER_TOKEN: "private",
      },
      { PATH: "/bin", AGENT_CANVAS_DAEMON_PORT: "9999" },
    ),
  ).toEqual({
    PATH: "/bin",
    AGENT_CANVAS_DAEMON_PORT: "4321",
    AGENT_CANVAS_DESKTOP_DEV_ORIGIN: "http://localhost:5321",
  });
  expect(desktopDevelopmentEnvironment({}, {}).AGENT_CANVAS_DESKTOP_DEV_ORIGIN).toBe(
    "http://localhost:5173",
  );
});

test("rejects invalid or colliding ports instead of connecting to another service", () => {
  for (const value of ["0", "65536", "NaN", "-1", "5173/path", " "])
    expect(() => developmentPorts({ AGENT_CANVAS_CONTROL_PORT: value })).toThrow();
  expect(() => developmentPorts({ AGENT_CANVAS_CONTROL_PORT: "43187" })).toThrow("different ports");
  expect(() => desktopDevelopmentEnvironment({ AGENT_CANVAS_CONTROL_PORT: "1420" })).toThrow(
    "reserved",
  );
});

test("busy port preflight leaves the existing listener untouched", async () => {
  const owner = createServer();
  await new Promise<void>((resolve) => owner.listen(0, "127.0.0.1", resolve));
  const address = owner.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  try {
    await expect(requireDevelopmentPort(address.port, "Daemon")).rejects.toThrow("already in use");
    expect(owner.listening).toBe(true);
  } finally {
    await new Promise<void>((resolve) => owner.close(() => resolve()));
  }
  await requireDevelopmentPort(address.port, "Daemon");
});
