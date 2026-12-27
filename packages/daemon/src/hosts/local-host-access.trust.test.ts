import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { initializeDaemonDatabase } from "../db/schema";
import { defaultTrustSettings } from "../auth/trust";
import { persistTrustRecord } from "../auth/trust-store";
import { createWorkflowActions } from "../workflow/actions";
import { createWorkflowStore } from "../workflow/store";
import { createLocalHostAccess } from "./local-host-access";

const HOST_ID = "local-host-under-test";
const T0 = "2026-08-16T12:00:00.000Z";
const HEAD_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SUBJECT = { kind: "pull_request" as const, pullRequestId: "pr-1" };

const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function dataDirectory(name: string): string {
  const directory = mkdtempSync(join(tmpdir(), `agent-canvas-local-trust-${name}-`));
  temporaryDirectories.push(directory);
  return directory;
}

/** Open a real daemon database with the real local-host access surface over it. */
function openHost(
  dataDir: string,
  roots: { approvedRootsCeiling?: string[]; alwaysApprovedRoots?: string[] } = {},
) {
  const raw = new Database(join(dataDir, "agent-canvas.sqlite"));
  initializeDaemonDatabase(raw);
  const access = createLocalHostAccess({
    db: raw as unknown as Parameters<typeof createLocalHostAccess>[0]["db"],
    hostId: HOST_ID,
    dataDir,
    bindHost: "127.0.0.1",
    port: 4127,
    daemonIdentity: { publicKey: "public-key-pem", privateKey: "private-key-pem" },
    // The daemon wires its own current host record here; use the real one.
    localHostRecord: () => access.currentHost(),
    ...roots,
    now: () => T0,
  });
  return { raw, access };
}

describe("local host trust is enforced, not just displayed", () => {
  test("first boot with no persisted record stays writable on defaults", () => {
    const dataDir = dataDirectory("first-boot");
    const { raw, access } = openHost(dataDir);
    expect(access.currentHost().pairing?.readOnly).toBe(false);
    expect(() => access.assertLocalWritable("Start workflow procedure run")).not.toThrow();
    raw.close();
  });

  test("a persisted read-only record blocks local mutations", () => {
    const dataDir = dataDirectory("read-only");
    const { raw, access } = openHost(dataDir);
    persistTrustRecord(
      raw,
      HOST_ID,
      {
        ...defaultTrustSettings("public-key-pem", T0),
        readOnly: true,
      },
      T0,
    );

    // The record the UI displays and the guard the daemon enforces must agree.
    expect(access.currentHost().pairing?.readOnly).toBe(true);
    expect(() => access.assertLocalWritable("Start workflow procedure run")).toThrow();
    raw.close();
  });

  test("the persisted record survives reopening the same data directory", () => {
    const dataDir = dataDirectory("restart");
    const first = openHost(dataDir);
    persistTrustRecord(
      first.raw,
      HOST_ID,
      {
        ...defaultTrustSettings("public-key-pem", T0),
        readOnly: true,
      },
      T0,
    );
    first.raw.close();

    // A replaced daemon process must not silently return to writable.
    const second = openHost(dataDir);
    expect(second.access.currentHost().pairing?.readOnly).toBe(true);
    expect(() => second.access.assertLocalWritable("Deliver workflow signal")).toThrow();
    second.raw.close();
  });

  test("restoring the record re-enables writes", () => {
    const dataDir = dataDirectory("restore");
    const { raw, access } = openHost(dataDir);
    persistTrustRecord(
      raw,
      HOST_ID,
      {
        ...defaultTrustSettings("public-key-pem", T0),
        readOnly: true,
      },
      T0,
    );
    expect(() => access.assertLocalWritable("Start workflow procedure run")).toThrow();

    persistTrustRecord(
      raw,
      HOST_ID,
      {
        ...defaultTrustSettings("public-key-pem", T0),
        readOnly: false,
      },
      T0,
    );
    expect(access.currentHost().pairing?.readOnly).toBe(false);
    expect(() => access.assertLocalWritable("Start workflow procedure run")).not.toThrow();
    raw.close();
  });

  test("with no configured ceiling a persisted record widens approved roots", () => {
    const dataDir = dataDirectory("roots-widen");
    const { raw, access } = openHost(dataDir);
    const defaults = defaultTrustSettings("public-key-pem", T0);
    persistTrustRecord(
      raw,
      HOST_ID,
      {
        ...defaults,
        approvedRoots: [...defaults.approvedRoots, "/etc"],
      },
      T0,
    );
    // Approved roots decide which projects can be added, so an operator edit
    // has to take effect on the next read rather than the next daemon start.
    expect(access.currentHost().pairing?.approvedRoots).toContain("/etc");
    expect(access.localApprovedRoots()).toContain("/etc");
    raw.close();
  });

  test("a configured ceiling still refuses to be widened past", () => {
    const dataDir = dataDirectory("roots-ceiling");
    const { raw, access } = openHost(dataDir, { approvedRootsCeiling: ["/srv/work"] });
    persistTrustRecord(
      raw,
      HOST_ID,
      {
        ...defaultTrustSettings("public-key-pem", T0),
        approvedRoots: ["/srv/work", "/etc"],
      },
      T0,
    );
    // A deployment that pinned the daemon's reach at launch keeps that promise.
    expect(access.localApprovedRoots()).toEqual(["/srv/work"]);
    raw.close();
  });

  test("daemon-owned roots survive a record that narrows everything away", () => {
    const dataDir = dataDirectory("roots-always");
    const { raw, access } = openHost(dataDir, { alwaysApprovedRoots: ["/var/canvas/conductors"] });
    persistTrustRecord(
      raw,
      HOST_ID,
      { ...defaultTrustSettings("public-key-pem", T0), approvedRoots: [] },
      T0,
    );
    // Conductor workspaces are approved by construction; an empty edit must not
    // leave the daemon unable to run its own sessions.
    expect(access.localApprovedRoots()).toEqual(["/var/canvas/conductors"]);
    raw.close();
  });

  test("a root written with a tilde resolves to the path the guard enforces", () => {
    const dataDir = dataDirectory("roots-tilde");
    const { raw, access } = openHost(dataDir);
    persistTrustRecord(
      raw,
      HOST_ID,
      { ...defaultTrustSettings("public-key-pem", T0), approvedRoots: ["~/code"] },
      T0,
    );
    const expected = join(homedir(), "code");
    expect(access.localApprovedRoots()).toContain(expected);
    expect(() =>
      access.assertLocalPathApproved(join(expected, "app"), "Add project"),
    ).not.toThrow();
    raw.close();
  });
});

describe("workflow mutations honor the same persisted trust", () => {
  test("a persisted read-only host refuses a real workflow start and signal", () => {
    const dataDir = dataDirectory("workflow");
    const { raw, access } = openHost(dataDir);
    const store = createWorkflowStore({ db: raw, now: () => T0 });
    const actions = createWorkflowActions({
      store,
      // The real guard, not a stub.
      assertLocalWritable: access.assertLocalWritable,
      now: () => T0,
      newId: () => "run-1",
    });
    actions.registerProcedures();
    actions.startPrReadinessRun({ subject: SUBJECT, headSha: HEAD_A });
    expect(store.listRuns()).toHaveLength(1);

    persistTrustRecord(
      raw,
      HOST_ID,
      {
        ...defaultTrustSettings("public-key-pem", T0),
        readOnly: true,
      },
      T0,
    );

    expect(() =>
      actions.startPrReadinessRun({
        subject: { kind: "pull_request", pullRequestId: "pr-2" },
        headSha: HEAD_A,
      }),
    ).toThrow();
    expect(() =>
      actions.deliverSignal("run-1", {
        type: "step.succeeded",
        source: "executor",
        sourceEventId: "sync-1",
        subject: SUBJECT,
        stepId: "sync_pull_request",
        attempt: 1,
        headSha: HEAD_A,
        observedAt: T0,
      }),
    ).toThrow();
    // Nothing was written by either refusal, and reads still work.
    expect(store.listRuns()).toHaveLength(1);
    expect(store.listSignals("run-1")).toEqual([]);
    expect(actions.getRun("run-1").run.id).toBe("run-1");
    raw.close();
  });
});
