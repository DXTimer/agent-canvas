import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DeploymentStore } from "./store";
import { deploymentResponseFilter } from "./privacy";

test("bootstrap, search envelopes, attention, and streams hide private resources", () => {
  const db = new Database(":memory:");
  try {
    const store = new DeploymentStore(db, "controller");
    const admin = store.initialize("Team", "Admin", "http://127.0.0.1:43187").member!;
    const alice = store.invite(admin.id, "invite", new Date(Date.now() + 60_000).toISOString(), {
      name: "Alice",
    });
    store.accept("invite", "worker");
    store.createJob("private-job", "worker", alice.id);
    store.bindJob("private-job", "worker", "private-session");
    store.createJob("shared-job", "worker", alice.id);
    store.bindJob("shared-job", "worker", "shared-session");
    store.share("session", "shared-session", alice.id, [{ memberId: admin.id, access: "full" }]);
    const project = deploymentResponseFilter(store, admin.id);
    const host = {
      id: "worker",
      name: "Worker",
      address: "private-address",
      capabilities: [],
      resources: { activeSessions: 99 },
      status: "online",
    };
    const result = project(
      {
        hosts: [host],
        sessions: [
          { id: "private-session", runtimeAdapter: "codex-cli", contextId: "secret" },
          { id: "shared-session", runtimeAdapter: "codex-cli", contextId: "shared" },
        ],
        contexts: [{ id: "secret", hostId: "worker", ownerSessionId: "private-session" }],
        attention: [{ type: "approval", severity: "high", body: "global-private" }],
        providerInstances: [{ hostId: "worker", config: { secret: "hidden" } }],
      },
      false,
    ) as Record<string, unknown[]>;
    expect(JSON.stringify(result)).not.toContain("private-session");
    expect(JSON.stringify(result)).not.toContain("global-private");
    expect(JSON.stringify(result)).not.toContain("private-address");
    expect(JSON.stringify(result)).not.toContain("hidden");
    expect(result.sessions).toEqual([
      {
        id: "shared-session",
        runtimeAdapter: "codex-cli",
        contextId: "shared",
        ownerMemberId: alice.id,
        access: "full",
        chatGptConnectionId: undefined,
      },
    ]);
    expect((result.hosts![0] as { access: string }).access).toBe("read");
    expect(
      project(
        { records: [{ session: { id: "private-session" }, match: "private-snippet" }] },
        false,
      ),
    ).toEqual({ records: [] });
    expect(
      project(
        { kind: "runtime_event", event: { sessionId: "private-session", text: "private-delta" } },
        true,
      ),
    ).toBeUndefined();
    expect(
      project(
        { kind: "attention", item: { type: "approval", severity: "high", body: "global-private" } },
        true,
      ),
    ).toBeUndefined();
    store.share("session", "shared-session", alice.id, []);
    expect(
      project({ kind: "session_status", session: { id: "shared-session" } }, true),
    ).toBeUndefined();
    expect(deploymentResponseFilter(store, admin.id, "hosts")([host], false)).toEqual([]);
    expect(
      deploymentResponseFilter(
        store,
        admin.id,
        "hosts",
      )({ hosts: [host], localHostId: "controller" }, false),
    ).toEqual({ hosts: [], localHostId: "controller" });
    expect(
      deploymentResponseFilter(
        store,
        admin.id,
        "providerInstances",
      )(
        {
          instances: [
            {
              id: "private-provider",
              hostId: "worker",
              kind: "codex-cli",
              config: { secret: "hidden" },
            },
          ],
        },
        false,
      ),
    ).toEqual({ instances: [] });
    expect(
      deploymentResponseFilter(
        store,
        admin.id,
        "contexts",
      )(
        { contexts: [{ id: "secret", hostId: "worker", ownerSessionId: "private-session" }] },
        false,
      ),
    ).toEqual({ contexts: [] });
    expect(
      deploymentResponseFilter(store, admin.id, "sessionLaunches")({ operations: [] }, false),
    ).toEqual({ operations: [] });
    expect(
      project({ kind: "future-unscoped-domain", prompt: "private content" }, true),
    ).toBeUndefined();
  } finally {
    db.close();
  }
});
