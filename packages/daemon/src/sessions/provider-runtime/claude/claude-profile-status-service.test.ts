import { expect, test } from "bun:test";
import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { createClaudeProfileStatusService } from "./claude-profile-status-service";
import { createClaudeProfileProbe, type ClaudeProbeQuery } from "./claude-profile-probe";
import { claudeProfileSnapshotSchema } from "@agent-canvas/shared";
import {
  INIT,
  USAGE,
  deferred,
  profile,
  observationContext,
} from "./claude-profile-status.test-fixture";

function harness(runQuery: ClaudeProbeQuery, ttlMs = 60_000, queueTimeoutMs = 20_000) {
  const profiles = new Map([
    ["work", profile()],
    ["alias", profile("alias")],
  ]);
  let now = Date.parse("2026-10-14T00:00:00Z"),
    loginRevision = "login-a",
    readonly = false;
  const service = createClaudeProfileStatusService({
    hostId: "owner",
    now: () => now,
    readProfile: (id) => profiles.get(id),
    resolve: async (instance, contextId) =>
      observationContext(
        instance,
        loginRevision,
        contextId ? `/workspace/${contextId}` : "/workspace",
      ),
    probe: createClaudeProfileProbe({ runQuery, now: () => now, usageTimeoutMs: 500 }),
    assertCanCheck: () => {
      if (readonly) throw new Error("private policy text");
    },
    ttlMs,
    queueTimeoutMs,
  });
  return {
    service,
    profiles,
    ref: { hostId: "owner", instanceId: "work" },
    advance: (ms: number) => {
      now += ms;
    },
    loginChanged: () => {
      loginRevision = "login-b";
    },
    setReadonly: () => {
      readonly = true;
    },
  };
}

test("queued checks recheck owner permissions before opening another native query", async () => {
  const started = deferred<void>(),
    usage = deferred<SDKControlGetUsageResponse>();
  let calls = 0;
  const h = harness(() => {
    calls++;
    return {
      initializationResult: async () => INIT,
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => {
        started.resolve();
        return usage.promise;
      },
      close: () => {},
    };
  });
  const first = h.service.check(h.ref);
  await started.promise;
  const queued = h.service.check({ ...h.ref, instanceId: "alias" });
  await h.service.read({ ...h.ref, instanceId: "alias" });
  h.setReadonly();
  usage.resolve(USAGE);
  await first;
  await expect(queued).rejects.toMatchObject({ failure: { code: "forbidden" } });
  expect(calls).toBe(1);
});

test("a busy shared credential scope has a bounded queue and does not cancel its current probe", async () => {
  const started = deferred<void>(),
    usage = deferred<SDKControlGetUsageResponse>();
  let calls = 0;
  const h = harness(
    () => {
      calls++;
      return {
        initializationResult: async () => INIT,
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => {
          started.resolve();
          return usage.promise;
        },
        close: () => {},
      };
    },
    60_000,
    5,
  );
  const first = h.service.check(h.ref);
  await started.promise;
  await expect(h.service.check({ ...h.ref, instanceId: "alias" })).rejects.toMatchObject({
    failure: { code: "busy" },
  });
  usage.resolve(USAGE);
  expect((await first).account.state).toBe("current");
  expect(calls).toBe(1);
});

test("cached reads do not launch Claude; shared refreshes deduplicate and observations expire independently", async () => {
  const started = deferred<void>(),
    usage = deferred<SDKControlGetUsageResponse>();
  let calls = 0;
  const h = harness(() => {
    calls++;
    started.resolve();
    return {
      initializationResult: async () => INIT,
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => usage.promise,
      close: () => {},
    };
  });
  expect((await h.service.read(h.ref)).account.state).toBe("unknown");
  expect(calls).toBe(0);
  const a = h.service.check(h.ref),
    b = h.service.check(h.ref);
  await started.promise;
  usage.resolve(USAGE);
  const [first, same] = await Promise.all([a, b]);
  expect(calls).toBe(1);
  expect(same).toEqual(first);
  expect(first.account.state).toBe("current");
  expect(first.quota.state).toBe("current");
  expect(claudeProfileSnapshotSchema.safeParse(first).success).toBe(true);
  h.advance(61_000);
  const old = await h.service.read(h.ref);
  expect(old.account.state).toBe("stale");
  expect(old.quota.state).toBe("stale");
  expect(calls).toBe(1);
});

test("quota failure preserves current account and retains only stale previous quota; reset time never manufactures capacity", async () => {
  let calls = 0;
  const h = harness(() => ({
    initializationResult: async () => INIT,
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
      if (calls++) throw new Error("native-token-canary");
      return {
        ...USAGE,
        rate_limits: { five_hour: { utilization: 100, resets_at: "2026-10-14T00:00:01Z" } },
      };
    },
    close: () => {},
  }));
  expect((await h.service.check(h.ref)).quota.state).toBe("current");
  h.advance(2000);
  const expired = await h.service.read(h.ref);
  expect(expired.quota).toMatchObject({
    state: "stale",
    value: { windows: [{ usedPercent: 100 }] },
  });
  const checked = await h.service.check(h.ref);
  expect(checked.account.state).toBe("current");
  expect(checked.quota).toMatchObject({ state: "stale", error: { code: "provider_unavailable" } });
  expect(JSON.stringify(checked)).not.toContain("native-token-canary");
});

test("profiles sharing native credentials serialize probes and observed login changes invalidate alias snapshots", async () => {
  const started = deferred<void>(),
    usage = deferred<SDKControlGetUsageResponse>();
  let calls = 0;
  const h = harness(() => {
    const call = ++calls;
    started.resolve();
    return {
      initializationResult: async () => INIT,
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
        call === 1 ? usage.promise : Promise.resolve(USAGE),
      close: () => {},
    };
  });
  const first = h.service.check(h.ref);
  await started.promise;
  const second = h.service.check({ ...h.ref, instanceId: "alias" });
  expect((await h.service.read({ ...h.ref, instanceId: "alias" })).account.state).toBe("unknown");
  expect(calls).toBe(1);
  usage.resolve(USAGE);
  await Promise.all([first, second]);
  expect(calls).toBe(2);
  h.loginChanged();
  expect((await h.service.read(h.ref)).account.state).toBe("unknown");
  expect((await h.service.read({ ...h.ref, instanceId: "alias" })).quota.state).toBe("unknown");
});

test.each(["configuration", "login", "invalidation"])(
  "a superseded %s check cannot publish late observations",
  async (change) => {
    const started = deferred<void>(),
      usage = deferred<SDKControlGetUsageResponse>();
    let closed = false;
    const h = harness(() => ({
      initializationResult: async () => INIT,
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => {
        started.resolve();
        return usage.promise;
      },
      close: () => {
        closed = true;
      },
    }));
    const pending = h.service.check(h.ref);
    await started.promise;
    if (change === "configuration") h.profiles.get("work")!.config.homePath = "/new/account";
    if (change === "login") h.loginChanged();
    if (change === "invalidation") h.service.invalidate("work");
    usage.resolve(USAGE);
    await expect(pending).rejects.toMatchObject({
      failure: { code: change === "invalidation" ? "cancelled" : "identity_changed" },
    });
    expect((await h.service.read(h.ref)).account.state).toBe("unknown");
    expect(closed).toBe(true);
  },
);

test("one cancelled caller does not cancel another waiter; read-only and foreign profile requests cannot check accounts", async () => {
  const started = deferred<void>(),
    usage = deferred<SDKControlGetUsageResponse>();
  let calls = 0;
  const h = harness(() => {
    calls++;
    return {
      initializationResult: async () => INIT,
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => {
        started.resolve();
        return usage.promise;
      },
      close: () => {},
    };
  });
  const abort = new AbortController();
  const a = h.service.check(h.ref, abort.signal),
    b = h.service.check(h.ref);
  await started.promise;
  abort.abort();
  await expect(a).rejects.toMatchObject({ failure: { code: "cancelled" } });
  usage.resolve(USAGE);
  expect((await b).account.state).toBe("current");
  expect(calls).toBe(1);
  h.setReadonly();
  expect((await h.service.read(h.ref)).account.state).toBe("current");
  await expect(h.service.check(h.ref)).rejects.toMatchObject({ failure: { code: "forbidden" } });
  await expect(h.service.read({ ...h.ref, hostId: "elsewhere" })).rejects.toMatchObject({
    failure: { code: "forbidden" },
  });
  await expect(h.service.read({ ...h.ref, instanceId: "missing" })).rejects.toMatchObject({
    failure: { code: "not_found" },
  });
  h.profiles.get("work")!.hostId = "foreign";
  await expect(h.service.read(h.ref)).rejects.toMatchObject({ failure: { code: "not_found" } });
  expect(calls).toBe(1);
});

test("a newly observed account cannot inherit stale quota from the previous login", async () => {
  let calls = 0;
  const h = harness(() => {
    const prior = calls++ === 0;
    return {
      initializationResult: async () =>
        prior ? INIT : { ...INIT, account: { ...INIT.account, email: "new@example.test" } },
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
        if (!prior) throw new Error("usage failure");
        return USAGE;
      },
      close: () => {},
    };
  });
  await h.service.check(h.ref);
  const changed = await h.service.check(h.ref);
  expect(changed.account).toMatchObject({ state: "current", value: { email: "new@example.test" } });
  expect(changed.quota.state).toBe("unavailable");
});
