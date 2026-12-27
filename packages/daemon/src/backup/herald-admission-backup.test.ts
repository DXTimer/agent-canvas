import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { canonicalWorkflowJson, type WorkflowHeraldSource } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  installWorkflowHeraldPollerLease,
  installWorkflowHeraldSource,
} from "../workflow/herald-trigger-admission";
import { createBackupActions } from "./actions";

const AT = "2026-09-15T10:00:00.000Z";
const SOURCE: WorkflowHeraldSource = {
  id: "herald-source-host-only",
  integrationId: "herald-github-issues-host-only",
  integrationDefinitionId: "herald",
  integrationDefinitionVersion: 7,
  queue: {
    serviceInstanceId: "service-host-only",
    customerId: "customer-host-only",
    endpointName: "issues-host-only",
    incarnation: "incarnation-host-only",
  },
  audience: "urn:uuid:11111111-1111-4111-8111-111111111111",
  repositoryId: "123",
  ownerHostId: "host-1",
  ownerEpoch: 1,
  sourceRevision: 1,
  authorizationBindingId: "auth-host-only",
  authorizationBindingRevision: 1,
  authorizationBindingDigest: `sha256:${"a".repeat(64)}`,
  authorizationStatus: "active",
  status: "active",
};

function actions(db: Database) {
  return createBackupActions({
    db,
    localHostId: "host-1",
    daemonVersion: "test",
    now: () => AT,
    assertLocalWritable: () => {},
  });
}

test("portable backup cannot carry or auto-activate Herald executable state", () => {
  const source = new Database(":memory:");
  initializeDaemonDatabase(source);
  installWorkflowHeraldSource(source, SOURCE, AT);
  installWorkflowHeraldPollerLease(
    source,
    {
      q: canonicalWorkflowJson(SOURCE.queue),
      sourceId: SOURCE.id,
      hostId: SOURCE.ownerHostId,
      ownerEpoch: SOURCE.ownerEpoch,
      generation: 1,
      ownerFence: "fence-1",
      owner: "poller-1",
      expiresAt: "2026-09-15T10:05:00.000Z",
    },
    AT,
  );
  source
    .prepare(
      `INSERT INTO workflow_herald_quarantines
     (id, source_id, q, message_id, receipt_handle, raw_body, raw_digest, assertion_wire,
      assertion_digest, deliver_count, reason, diagnostic, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "quarantine-1",
      SOURCE.id,
      canonicalWorkflowJson(SOURCE.queue),
      `msg_${"a".repeat(64)}`,
      Buffer.from("receipt"),
      Buffer.from("body"),
      `sha256:${"b".repeat(64)}`,
      Buffer.from("assertion"),
      `sha256:${"c".repeat(64)}`,
      1,
      "poison_assertion",
      "redacted",
      AT,
    );

  const bundle = actions(source).exportBackup();
  expect(JSON.stringify(bundle)).not.toContain(SOURCE.id);
  expect(Object.keys(bundle.tables)).not.toContain("workflow_herald_sources");

  const destination = new Database(":memory:");
  initializeDaemonDatabase(destination);
  actions(destination).importBackup({ bundle });
  expect(
    destination.prepare("SELECT COUNT(*) AS count FROM workflow_herald_sources").get(),
  ).toEqual({ count: 0 });
  expect(
    destination.prepare("SELECT COUNT(*) AS count FROM workflow_herald_quarantines").get(),
  ).toEqual({ count: 0 });

  actions(source).clearPortableState();
  expect(source.prepare("SELECT COUNT(*) AS count FROM workflow_herald_sources").get()).toEqual({
    count: 0,
  });
  expect(
    source.prepare("SELECT COUNT(*) AS count FROM workflow_herald_poller_leases").get(),
  ).toEqual({ count: 0 });
  expect(source.prepare("SELECT COUNT(*) AS count FROM workflow_herald_quarantines").get()).toEqual(
    { count: 0 },
  );
  source.close();
  destination.close();
});
