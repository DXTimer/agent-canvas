import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { HeraldConsumerSourceConfig, WorkflowHeraldSource } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  configureWorkflowHeraldConsumer,
  installWorkflowHeraldSource,
} from "./herald-trigger-admission";
import {
  createWorkflowHeraldTriggerWorker,
  isHeraldAssertionKeyStatusFresh,
  type HeraldTriggerWorkerDatabase,
} from "./herald-trigger-worker";
import type { HeraldConsumerClient } from "./herald-consumer-client";

const HOST = "host-herald-test";
const SOURCE_ID = "source-herald-test";
const CONFIG: HeraldConsumerSourceConfig = {
  dataUrl: "https://herald.example",
  credentialRef: "keychain:herald-test",
  pinnedServiceInstanceId: "service-1",
  pinnedAudience: "issues",
  pinnedRingRevision: 1,
  pinnedAssertionKeys: [
    {
      kid: "hak_" + "a".repeat(64),
      keyVersion: 1,
      publicKey: "A".repeat(43),
    },
  ],
};

function database(): { db: Database; close: () => void } {
  const directory = mkdtempSync(join(tmpdir(), "herald-worker-test-"));
  const path = join(directory, "daemon.sqlite");
  const db = new Database(path);
  initializeDaemonDatabase(db);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
  return {
    db,
    close: () => {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function source(status: WorkflowHeraldSource["status"] = "active"): WorkflowHeraldSource {
  return {
    id: SOURCE_ID,
    integrationId: "github-issues",
    integrationDefinitionId: "herald",
    integrationDefinitionVersion: 7,
    queue: {
      serviceInstanceId: "service-1",
      customerId: "customer-1",
      endpointName: "issues",
      incarnation: "inc-1",
    },
    audience: "issues",
    repositoryId: "123",
    ownerHostId: HOST,
    ownerEpoch: 1,
    sourceRevision: 1,
    authorizationBindingId: "auth-1",
    authorizationBindingRevision: 1,
    authorizationBindingDigest: ("sha256:" + "b".repeat(64)) as `sha256:${string}`,
    authorizationStatus: "active",
    status,
    consumer: status === "active" ? CONFIG : undefined,
  };
}

function worker(
  db: Database,
  createClient: () => HeraldConsumerClient,
  count: { value: number },
  localHostId = HOST,
) {
  return createWorkflowHeraldTriggerWorker({
    db: db as unknown as HeraldTriggerWorkerDatabase,
    localHostId,
    owner: "poller-test",
    now: () => "2026-09-15T10:00:00.000Z",
    nowMs: () => Date.parse("2026-09-15T10:00:00.000Z"),
    resolveCredential: () => "token",
    createClient: () => {
      count.value += 1;
      return createClient();
    },
  });
}

test("Herald assertion-key status cache is fresh through 60 seconds, then refreshes", () => {
  expect(isHeraldAssertionKeyStatusFresh(1_000, 60_000)).toBe(true);
  expect(isHeraldAssertionKeyStatusFresh(1_000, 61_000)).toBe(true);
  expect(isHeraldAssertionKeyStatusFresh(1_000, 61_001)).toBe(false);
  expect(isHeraldAssertionKeyStatusFresh(61_000, 60_999)).toBe(false);
});

test("disabled Herald sources do not create clients or claim poller leases", async () => {
  const fixture = database();
  try {
    installWorkflowHeraldSource(fixture.db, source("disabled"), "2026-09-15T10:00:00.000Z");
    const count = { value: 0 };
    const client = {} as HeraldConsumerClient;
    const heraldWorker = worker(fixture.db, () => client, count);
    const sourceRow = fixture.db
      .prepare("SELECT * FROM workflow_herald_sources WHERE id = ?")
      .get(SOURCE_ID) as never;

    expect(await heraldWorker.runSource(sourceRow)).toBe("idle");
    expect(count.value).toBe(0);
    expect(
      fixture.db.prepare("SELECT COUNT(*) AS count FROM workflow_herald_poller_leases").get(),
    ).toEqual({ count: 0 });
  } finally {
    fixture.close();
  }
});

test("persisted consumer identity changes invalidate the client cache", () => {
  const fixture = database();
  try {
    installWorkflowHeraldSource(fixture.db, source(), "2026-09-15T10:00:00.000Z");
    const count = { value: 0 };
    const client = {} as HeraldConsumerClient;
    const heraldWorker = worker(fixture.db, () => client, count);

    expect(heraldWorker.status().configured).toBe(1);
    expect(heraldWorker.status().configured).toBe(1);
    expect(count.value).toBe(1);
    configureWorkflowHeraldConsumer(
      fixture.db,
      SOURCE_ID,
      { ...CONFIG, credentialRef: "keychain:herald-test-v2" },
      "2026-09-15T10:01:00.000Z",
    );
    expect(heraldWorker.status().configured).toBe(1);
    expect(count.value).toBe(2);
  } finally {
    fixture.close();
  }
});

test("an expired lease advances generation before the same owner can poll again", async () => {
  const fixture = database();
  try {
    installWorkflowHeraldSource(fixture.db, source(), "2026-09-15T10:00:00.000Z");
    let currentMs = Date.parse("2026-09-15T10:00:00.000Z");
    const count = { value: 0 };
    const client = {
      poll: async () => ({
        status: "empty" as const,
        incarnation: "inc-1",
        queueDepth: 0,
        dlqDepth: 0,
      }),
    } as unknown as HeraldConsumerClient;
    const heraldWorker = createWorkflowHeraldTriggerWorker({
      db: fixture.db as unknown as HeraldTriggerWorkerDatabase,
      localHostId: HOST,
      owner: "poller-test",
      now: () => new Date(currentMs).toISOString(),
      nowMs: () => currentMs,
      resolveCredential: () => "token",
      createClient: () => {
        count.value += 1;
        return client;
      },
    });
    const sourceRow = () =>
      fixture.db
        .prepare("SELECT * FROM workflow_herald_sources WHERE id = ?")
        .get(SOURCE_ID) as never;

    expect(await heraldWorker.runSource(sourceRow())).toBe("idle");
    expect(
      (
        fixture.db.prepare("SELECT generation FROM workflow_herald_poller_leases").get() as {
          generation: number;
        }
      ).generation,
    ).toBe(1);
    currentMs += 121_000;
    expect(await heraldWorker.runSource(sourceRow())).toBe("idle");
    expect(
      (
        fixture.db.prepare("SELECT generation FROM workflow_herald_poller_leases").get() as {
          generation: number;
        }
      ).generation,
    ).toBe(2);
    expect(count.value).toBe(1);
  } finally {
    fixture.close();
  }
});

test("settlement updates are fenced if ownership changes during the remote ACK", async () => {
  const fixture = database();
  try {
    installWorkflowHeraldSource(fixture.db, source(), "2026-09-15T10:00:00.000Z");
    const q = (
      fixture.db.prepare("SELECT q FROM workflow_herald_sources WHERE id = ?").get(SOURCE_ID) as {
        q: string;
      }
    ).q;
    fixture.db
      .prepare(
        `INSERT INTO workflow_herald_poller_leases
         (q, source_id, host_id, owner_epoch, generation, owner_fence, lease_owner, lease_expires_at, status, updated_at)
         VALUES (?, ?, ?, 1, 1, 'old-fence', 'old-owner', '2026-09-15T09:59:00.000Z', 'active', ?)`,
      )
      .run(q, SOURCE_ID, HOST, "2026-09-15T10:00:00.000Z");
    fixture.db
      .prepare(
        `INSERT INTO workflow_herald_settlement_attempts
         (id, source_id, message_id, inbox_id, receipt_handle, lease_expires_at_ms, deliver_count,
          generation, poller_lease_owner, owner_host_id, owner_epoch, ack_state, admission_outcome,
          diagnostic, created_at, updated_at)
         VALUES ('settlement-1', ?, 'msg_' || printf('%064d', 1), NULL, ?, 1000, 1, 1,
                 'old-owner', ?, 1, 'uncertain', 'admitted', NULL, ?, ?)`,
      )
      .run(
        SOURCE_ID,
        Buffer.from("receipt-1"),
        HOST,
        "2026-09-15T10:00:00.000Z",
        "2026-09-15T10:00:00.000Z",
      );
    const client = {
      ack: async () => {
        fixture.db
          .prepare(
            "UPDATE workflow_herald_poller_leases SET lease_owner = 'transferred-owner' WHERE source_id = ?",
          )
          .run(SOURCE_ID);
        return { status: "accepted" as const };
      },
    } as unknown as HeraldConsumerClient;
    const count = { value: 0 };
    const heraldWorker = worker(
      fixture.db,
      () => {
        count.value += 1;
        return client;
      },
      { value: 0 },
    );

    await heraldWorker.reconcilePendingSettlements();
    expect(count.value).toBe(1);
    expect(
      (
        fixture.db
          .prepare(
            "SELECT ack_state FROM workflow_herald_settlement_attempts WHERE id = 'settlement-1'",
          )
          .get() as { ack_state: string }
      ).ack_state,
    ).toBe("uncertain");
  } finally {
    fixture.close();
  }
});

test("a new owner epoch reclaims the old lease while the old owner fails closed", async () => {
  const fixture = database();
  const NEW_HOST = "host-herald-test-new";
  try {
    installWorkflowHeraldSource(fixture.db, source(), "2026-09-15T10:00:00.000Z");
    const oldPolls = { value: 0 };
    const oldClient = {
      poll: async () => {
        oldPolls.value += 1;
        return { status: "empty" as const, incarnation: "inc-1", queueDepth: 0, dlqDepth: 0 };
      },
    } as unknown as HeraldConsumerClient;
    const oldWorker = worker(fixture.db, () => oldClient, { value: 0 });
    const oldSourceRow = fixture.db
      .prepare("SELECT * FROM workflow_herald_sources WHERE id = ?")
      .get(SOURCE_ID) as never;
    expect(await oldWorker.runSource(oldSourceRow)).toBe("idle");
    fixture.db
      .prepare(
        `INSERT INTO workflow_herald_settlement_attempts
         (id, source_id, message_id, inbox_id, receipt_handle, lease_expires_at_ms, deliver_count,
          generation, poller_lease_owner, owner_host_id, owner_epoch, ack_state, admission_outcome,
          diagnostic, created_at, updated_at)
         VALUES ('takeover-settlement', ?, ?, NULL, ?, 1000, 1, 1, 'poller-test', ?, 1,
                 'uncertain', 'admitted', NULL, ?, ?)`,
      )
      .run(
        SOURCE_ID,
        "msg_" + "1".repeat(64),
        Buffer.from("receipt-takeover"),
        HOST,
        "2026-09-15T10:00:00.000Z",
        "2026-09-15T10:00:00.000Z",
      );
    fixture.db
      .prepare("UPDATE workflow_herald_sources SET host_id = ?, owner_epoch = 2 WHERE id = ?")
      .run(NEW_HOST, SOURCE_ID);

    let acknowledgements = 0;
    let newPolls = 0;
    const newClient = {
      ack: async () => {
        acknowledgements += 1;
        return { status: "accepted" as const };
      },
      poll: async () => {
        newPolls += 1;
        return { status: "empty" as const, incarnation: "inc-1", queueDepth: 0, dlqDepth: 0 };
      },
    } as unknown as HeraldConsumerClient;
    const newWorker = worker(fixture.db, () => newClient, { value: 0 }, NEW_HOST);
    const newSourceRow = fixture.db
      .prepare("SELECT * FROM workflow_herald_sources WHERE id = ?")
      .get(SOURCE_ID) as never;

    await newWorker.reconcilePendingSettlements();
    expect(acknowledgements).toBe(1);
    expect(
      (
        fixture.db
          .prepare(
            "SELECT ack_state FROM workflow_herald_settlement_attempts WHERE id = 'takeover-settlement'",
          )
          .get() as { ack_state: string }
      ).ack_state,
    ).toBe("acked");
    expect(
      fixture.db
        .prepare("SELECT host_id, owner_epoch, generation FROM workflow_herald_poller_leases")
        .get() as {
        host_id: string;
        owner_epoch: number;
        generation: number;
      },
    ).toEqual({ host_id: NEW_HOST, owner_epoch: 2, generation: 2 });
    expect(await newWorker.runSource(newSourceRow)).toBe("idle");
    expect(newPolls).toBe(1);
    expect(await oldWorker.runSource(oldSourceRow)).toBe("idle");
    expect(oldPolls.value).toBe(1);
  } finally {
    fixture.close();
  }
});
