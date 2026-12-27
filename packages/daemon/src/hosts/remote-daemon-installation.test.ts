import { expect, test } from "bun:test";
import { failureAfterRollback } from "./remote-daemon-installation";

const failure = new Error("Remote daemon did not become healthy: Unable to connect.");

test("a rollback that comes back up reports the original failure", () => {
  return failureAfterRollback({
    hostName: "Mac mini",
    failure,
    rollback: () => undefined,
    waitForHealth: async () => ({ ok: true }),
  }).then((thrown) => {
    expect(thrown).toBe(failure);
  });
});

test("a rollback that does not come back up says the host is down", async () => {
  // The case that matters: the new release migrated the database before it
  // died, so restoring the old executable leaves it facing a schema it refuses
  // to open. Reporting only the original failure describes a host that is fine.
  const thrown = (await failureAfterRollback({
    hostName: "Mac mini",
    failure,
    rollback: () => undefined,
    waitForHealth: async () => {
      throw new Error("Remote daemon did not become healthy: Unable to connect.");
    },
  })) as Error & { status?: number };

  expect(thrown).not.toBe(failure);
  expect(thrown.status).toBe(502);
  expect(thrown.message).toContain("Mac mini is down");
  // Names the one cause that rolling back again cannot fix.
  expect(thrown.message).toContain("unknown migration ids");
  expect(thrown.message).toContain("forward, not back");
  // The original failure is still carried, not replaced.
  expect(thrown.message).toContain("Unable to connect");
});

test("a rollback that cannot even run is reported the same way", async () => {
  const thrown = (await failureAfterRollback({
    hostName: "Mac mini",
    failure,
    rollback: () => {
      throw new Error("ssh: connection refused");
    },
    waitForHealth: async () => ({ ok: true }),
  })) as Error & { status?: number };

  expect(thrown.status).toBe(502);
  expect(thrown.message).toContain("is down");
});
